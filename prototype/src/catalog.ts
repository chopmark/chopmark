// Reading the Postgres catalogs and deciding, per table, whether Chopmark can
// handle it exactly (design section 4).

import type pg from 'pg';
import { queryObjects, type Cell } from './db.js';
import { catalogName, type Ident } from './sql.js';

/** Built-in types whose text form Chopmark has validated, by OID (OIDs of built-in types never change). */
export const VALIDATED_BUILTIN_TYPES: Readonly<Record<string, string>> = {
  '20': 'bigint',
  '21': 'smallint',
  '23': 'integer',
  '1700': 'numeric',
  '25': 'text',
  '1043': 'character varying',
  '1042': 'character',
  '16': 'boolean',
  '1082': 'date',
  '1083': 'time without time zone',
  '1114': 'timestamp without time zone',
  '1184': 'timestamp with time zone',
  '1186': 'interval',
  '2950': 'uuid',
  '17': 'bytea',
  '114': 'json',
  '3802': 'jsonb',
};

export interface TypeSupport {
  supported: boolean;
  reason?: string;
}

export interface ColumnInfo {
  name: Ident;
  attnum: number;
  typeOid: string;
  type: string;
  notNull: boolean;
  generated: boolean;
  identity: string;
  support: TypeSupport;
}

export interface TriggerInfo {
  name: string;
  rowLevel: boolean;
  constraint: boolean;
  onUpdate: boolean;
  enabled: string;
  definition: string;
  functionDigest: string;
}

export interface ReferenceInfo {
  constraint: string;
  table: string;
  columns: string[];
  action: string;
}

export interface TableInfo {
  schema: Ident;
  name: Ident;
  oid: string;
  relkind: string;
  isPartition: boolean;
  persistence: string;
  rowSecurity: boolean;
  forceRowSecurity: boolean;
  rules: string[];
  columns: ColumnInfo[];
  primaryKey: Ident[];
  triggers: TriggerInfo[];
  referencedBy: ReferenceInfo[];
}

/** What the developer decided about a table at init. */
export interface TableSettings {
  schema: string;
  name: string;
  automaticColumns: string[];
  acknowledgedTriggers: string[];
  acceptUnseenEffects: boolean;
}

export interface Compatibility {
  table: string;
  exists: boolean;
  supported: boolean;
  reasons: string[];
  warnings: string[];
  /** Row triggers that run on update and still need to be acknowledged by name. */
  unacknowledgedTriggers: string[];
  /** Statement-level and constraint triggers: their effects are not seen in the preview. */
  unseenEffectTriggers: string[];
  /** Columns whose change is refused, with the reason. */
  lockedColumns: Record<string, string>;
}

const t = (value: Cell): boolean => value === 'true';
const s = (value: Cell): string => value ?? '';

export function tableLabel(schema: string, name: string): string {
  return `${schema}.${name}`;
}

export async function readTable(client: pg.Client, schema: string, name: string): Promise<TableInfo | null> {
  const rel = await queryObjects(
    client,
    `SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name, c.relkind::text AS relkind,
            c.relispartition::text AS is_partition, c.relpersistence::text AS persistence,
            c.relrowsecurity::text AS rls, c.relforcerowsecurity::text AS force_rls
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2`,
    [schema, name],
  );
  if (rel.length === 0) return null;
  const r = rel[0]!;
  const oid = s(r.oid);

  const columnRows = await queryObjects(
    client,
    `SELECT a.attnum::text AS attnum, a.attname AS name, a.atttypid::text AS type_oid,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull::text AS not_null, a.attgenerated::text AS generated, a.attidentity::text AS identity
       FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [oid],
  );
  const memo = new Map<string, TypeSupport>();
  const columns: ColumnInfo[] = [];
  for (const c of columnRows) {
    columns.push({
      name: catalogName(s(c.name)),
      attnum: Number(c.attnum),
      typeOid: s(c.type_oid),
      type: s(c.type),
      notNull: t(c.not_null),
      generated: s(c.generated) !== '',
      identity: s(c.identity),
      support: await typeSupport(client, s(c.type_oid), memo, 0),
    });
  }

  const pkRows = await queryObjects(
    client,
    `SELECT a.attname AS name
       FROM pg_catalog.pg_index i
      CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE i.indrelid = $1::oid AND i.indisprimary
      ORDER BY k.ord`,
    [oid],
  );

  const ruleRows = await queryObjects(
    client,
    `SELECT r.rulename AS name FROM pg_catalog.pg_rewrite r
      WHERE r.ev_class = $1::oid AND r.rulename <> '_RETURN' ORDER BY 1`,
    [oid],
  );

  const triggerRows = await queryObjects(
    client,
    `SELECT tg.tgname AS name, tg.tgtype::text AS tgtype, tg.tgenabled::text AS enabled,
            (tg.tgconstraint <> 0)::text AS is_constraint,
            pg_catalog.pg_get_triggerdef(tg.oid) AS definition,
            encode(sha256(convert_to(coalesce(p.prosrc, '') || '/' || coalesce(p.probin, ''), 'UTF8')), 'hex') AS function_digest
       FROM pg_catalog.pg_trigger tg
       JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
      WHERE tg.tgrelid = $1::oid AND NOT tg.tgisinternal
      ORDER BY tg.tgname`,
    [oid],
  );
  const triggers: TriggerInfo[] = triggerRows.map((tr) => {
    const type = Number(tr.tgtype);
    return {
      name: s(tr.name),
      rowLevel: (type & 1) !== 0,
      constraint: t(tr.is_constraint),
      onUpdate: (type & 16) !== 0,
      enabled: s(tr.enabled),
      definition: s(tr.definition),
      functionDigest: s(tr.function_digest),
    };
  });

  const refRows = await queryObjects(
    client,
    `SELECT con.conname AS constraint, cn.nspname AS schema, cc.relname AS name,
            con.confupdtype::text AS action, a.attname AS column
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class cc ON cc.oid = con.conrelid
       JOIN pg_catalog.pg_namespace cn ON cn.oid = cc.relnamespace
      CROSS JOIN LATERAL unnest(con.confkey) AS k(attnum)
       JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
      WHERE con.contype = 'f' AND con.confrelid = $1::oid
      ORDER BY con.conname, a.attname`,
    [oid],
  );
  const refs = new Map<string, ReferenceInfo>();
  for (const ref of refRows) {
    const key = `${s(ref.schema)}.${s(ref.name)}.${s(ref.constraint)}`;
    let entry = refs.get(key);
    if (!entry) {
      entry = { constraint: s(ref.constraint), table: tableLabel(s(ref.schema), s(ref.name)), columns: [], action: s(ref.action) };
      refs.set(key, entry);
    }
    entry.columns.push(s(ref.column));
  }

  return {
    schema: catalogName(s(r.schema)),
    name: catalogName(s(r.name)),
    oid,
    relkind: s(r.relkind),
    isPartition: t(r.is_partition),
    persistence: s(r.persistence),
    rowSecurity: t(r.rls),
    forceRowSecurity: t(r.force_rls),
    rules: ruleRows.map((x) => s(x.name)),
    columns,
    primaryKey: pkRows.map((x) => catalogName(s(x.name))),
    triggers,
    referencedBy: [...refs.values()],
  };
}

async function typeSupport(client: pg.Client, oid: string, memo: Map<string, TypeSupport>, depth: number): Promise<TypeSupport> {
  if (VALIDATED_BUILTIN_TYPES[oid]) return { supported: true };
  const cached = memo.get(oid);
  if (cached) return cached;
  if (depth > 8) return { supported: false, reason: 'type nesting is too deep' };
  const rows = await queryObjects(
    client,
    `SELECT ty.typtype::text AS typtype, ty.typbasetype::text AS base, ty.typelem::text AS elem,
            (e.oid IS NOT NULL AND e.typarray = ty.oid)::text AS is_array,
            pg_catalog.format_type(ty.oid, NULL) AS display
       FROM pg_catalog.pg_type ty
       LEFT JOIN pg_catalog.pg_type e ON e.oid = ty.typelem
      WHERE ty.oid = $1::oid`,
    [oid],
  );
  let result: TypeSupport;
  if (rows.length === 0) {
    result = { supported: false, reason: `type ${oid} was not found` };
  } else {
    const row = rows[0]!;
    const display = s(row.display);
    if (s(row.typtype) === 'e') {
      result = { supported: true };
    } else if (s(row.typtype) === 'd') {
      const base = await typeSupport(client, s(row.base), memo, depth + 1);
      result = base.supported ? base : { supported: false, reason: `domain ${display}: ${base.reason}` };
    } else if (t(row.is_array)) {
      const element = await typeSupport(client, s(row.elem), memo, depth + 1);
      result = element.supported ? element : { supported: false, reason: `array ${display}: ${element.reason}` };
    } else {
      result = { supported: false, reason: `type ${display} is not one whose text form Chopmark has validated` };
    }
  }
  memo.set(oid, result);
  return result;
}

const RELKIND_NAMES: Record<string, string> = {
  v: 'a view',
  m: 'a materialized view',
  f: 'a foreign table',
  p: 'a partitioned table',
  S: 'a sequence',
  i: 'an index',
  c: 'a composite type',
  t: 'a TOAST table',
};

const FK_ACTIONS: Record<string, string> = { c: 'ON UPDATE CASCADE', n: 'ON UPDATE SET NULL', d: 'ON UPDATE SET DEFAULT' };

/** Decides whether Chopmark can handle the table exactly, with the reasons if not. */
export function compatibility(info: TableInfo | null, settings: TableSettings): Compatibility {
  const label = tableLabel(settings.schema, settings.name);
  const out: Compatibility = {
    table: label,
    exists: info !== null,
    supported: false,
    reasons: [],
    warnings: [],
    unacknowledgedTriggers: [],
    unseenEffectTriggers: [],
    lockedColumns: {},
  };
  if (!info) {
    out.reasons.push('the table was not found');
    return out;
  }
  if (info.relkind !== 'r') {
    out.reasons.push(`it is ${RELKIND_NAMES[info.relkind] ?? 'not an ordinary table'}`);
  }
  if (info.isPartition) out.reasons.push('it is a partition of another table');
  if (info.persistence === 't') out.reasons.push('it is a temporary table');
  if (info.primaryKey.length === 0) out.reasons.push('it has no primary key');
  if (info.rowSecurity || info.forceRowSecurity) out.reasons.push('row-level security is enabled on it');
  if (info.rules.length > 0) out.reasons.push(`it has rules (${info.rules.join(', ')}), which can rewrite an update into other statements`);

  for (const column of info.columns) {
    if (!column.support.supported) {
      out.reasons.push(`column "${column.name}": ${column.support.reason}`);
    }
  }

  const columnNames = new Set<string>(info.columns.map((c) => c.name));
  for (const automatic of settings.automaticColumns) {
    if (!columnNames.has(automatic)) {
      out.reasons.push(`the automatic column "${automatic}" declared at init does not exist`);
    } else if ((info.primaryKey as string[]).includes(automatic)) {
      out.reasons.push(`the automatic column "${automatic}" is part of the primary key`);
    }
  }

  for (const trigger of info.triggers) {
    if (!trigger.onUpdate) continue;
    if (!trigger.rowLevel || trigger.constraint) {
      const kind = trigger.constraint ? 'a constraint trigger' : 'a statement-level trigger';
      out.unseenEffectTriggers.push(trigger.name);
      if (settings.acceptUnseenEffects) {
        out.warnings.push(`trigger "${trigger.name}" is ${kind}; its effects are not seen in the preview (accepted at init: "accept unseen effects")`);
      } else {
        out.reasons.push(`trigger "${trigger.name}" is ${kind}; its effects are not seen in the preview`);
      }
    } else if (!settings.acknowledgedTriggers.includes(trigger.name)) {
      out.unacknowledgedTriggers.push(trigger.name);
      out.reasons.push(`trigger "${trigger.name}" runs on update and has not been acknowledged at init`);
    }
  }

  for (const ref of info.referencedBy) {
    const action = FK_ACTIONS[ref.action];
    if (!action) continue;
    for (const column of ref.columns) {
      out.lockedColumns[column] = `referenced by ${ref.table} (constraint "${ref.constraint}") with ${action}; changing it would write to that table`;
    }
  }

  if (settings.acceptUnseenEffects) {
    out.warnings.push('accept unseen effects is on for this table: changes may have effects the review does not show');
  }
  out.supported = out.reasons.length === 0;
  return out;
}

/** The table's shape as stored with a change and checked again before writing. */
export interface TableShape {
  tableOid: string;
  columns: { name: string; typeOid: string; type: string; generated: boolean }[];
  primaryKey: string[];
  triggers: { name: string; enabled: string; definition: string; functionDigest: string }[];
  rowSecurity: boolean;
  rules: string[];
}

export function tableShape(info: TableInfo): TableShape {
  return {
    tableOid: info.oid,
    columns: info.columns.map((c) => ({ name: c.name, typeOid: c.typeOid, type: c.type, generated: c.generated })),
    primaryKey: [...info.primaryKey],
    triggers: info.triggers.map((tr) => ({ name: tr.name, enabled: tr.enabled, definition: tr.definition, functionDigest: tr.functionDigest })),
    rowSecurity: info.rowSecurity || info.forceRowSecurity,
    rules: [...info.rules],
  };
}

/** Describes how two shapes differ, or returns null when they are the same. */
export function shapeDifference(stored: TableShape, now: TableShape): string | null {
  if (stored.tableOid !== now.tableOid) return 'the table was dropped and created again';
  const storedCols = new Map(stored.columns.map((c) => [c.name, c]));
  const nowCols = new Map(now.columns.map((c) => [c.name, c]));
  for (const [name, c] of nowCols) {
    const before = storedCols.get(name);
    if (!before) return `column "${name}" was added`;
    if (before.typeOid !== c.typeOid || before.type !== c.type) return `column "${name}" changed type from ${before.type} to ${c.type}`;
    if (before.generated !== c.generated) return `column "${name}" changed whether it is generated`;
  }
  for (const name of storedCols.keys()) {
    if (!nowCols.has(name)) return `column "${name}" was removed`;
  }
  if (stored.columns.map((c) => c.name).join('\u0000') !== now.columns.map((c) => c.name).join('\u0000')) return 'the column order changed';
  if (stored.primaryKey.join('\u0000') !== now.primaryKey.join('\u0000')) return 'the primary key changed';
  if (stored.rowSecurity !== now.rowSecurity) return 'row-level security was switched';
  if (stored.rules.join('\u0000') !== now.rules.join('\u0000')) return 'the table rules changed';
  const storedTriggers = JSON.stringify(stored.triggers);
  if (storedTriggers !== JSON.stringify(now.triggers)) return 'the table triggers changed';
  return null;
}

export interface DatabaseIdentity {
  label: string;
  host: string;
  port: string;
  database: string;
  databaseOid: string;
  systemIdentifier: string | null;
  serverVersion: string;
}

export async function readIdentity(client: pg.Client, connectionString: string): Promise<DatabaseIdentity & { serverVersionNum: number }> {
  const rows = await queryObjects(
    client,
    `SELECT current_database() AS database,
            (SELECT d.oid::text FROM pg_catalog.pg_database d WHERE d.datname = current_database()) AS database_oid,
            current_setting('server_version_num') AS version_num,
            current_setting('server_version') AS version`,
  );
  const row = rows[0]!;
  let systemIdentifier: string | null = null;
  try {
    const sys = await queryObjects(client, 'SELECT system_identifier::text AS id FROM pg_catalog.pg_control_system()');
    systemIdentifier = sys[0]?.id ?? null;
  } catch {
    systemIdentifier = null;
  }
  const url = new URL(connectionString);
  const host = url.hostname || url.searchParams.get('host') || 'local socket';
  const port = url.port || '5432';
  const database = s(row.database);
  return {
    label: `${database} on ${host}:${port}`,
    host,
    port,
    database,
    databaseOid: s(row.database_oid),
    systemIdentifier,
    serverVersion: s(row.version),
    serverVersionNum: Number(row.version_num),
  };
}

/** Describes how two identities differ, or returns null when they name the same database. */
export function identityDifference(stored: DatabaseIdentity, now: DatabaseIdentity): string | null {
  if (stored.database !== now.database) return `database name is ${now.database}, expected ${stored.database}`;
  if (stored.databaseOid !== now.databaseOid) return `database oid is ${now.databaseOid}, expected ${stored.databaseOid}`;
  if (stored.systemIdentifier && now.systemIdentifier && stored.systemIdentifier !== now.systemIdentifier) {
    return `server system identifier is ${now.systemIdentifier}, expected ${stored.systemIdentifier}`;
  }
  return null;
}

export interface ListedTable {
  schema: string;
  name: string;
  relkind: string;
}

export async function listTables(client: pg.Client): Promise<ListedTable[]> {
  const rows = await queryObjects(
    client,
    `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS relkind
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND n.nspname <> 'information_schema'
        AND n.nspname <> 'chopmark'
        AND n.nspname NOT LIKE 'pg\\_%'
      ORDER BY 1, 2`,
  );
  return rows.map((r) => ({ schema: s(r.schema), name: s(r.name), relkind: s(r.relkind) }));
}
