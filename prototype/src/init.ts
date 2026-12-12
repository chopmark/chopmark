// chopmark init (design sections 4, 8 and 9).
//
// Order: connect; check that the connecting user can create what is needed
// (before anything else is asked); choose tables; compatibility report; print
// the role and schema SQL and run it only after the developer types "apply";
// set the approval passphrase; write Chopmark's configuration and data
// directory; optionally write the MCP client configuration.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type pg from 'pg';
import { compatibility, listTables, readIdentity, readTable, tableLabel, type Compatibility, type TableInfo, type TableSettings } from './catalog.js';
import { configPath, DEFAULT_LIMITS, limitsWithEnvironment, saveConfig, writeFileAtomic, type Config } from './config.js';
import { closeQuietly, describeError, isPostgresUrl, openConnection, queryObjects, redact, withCredentials } from './db.js';
import { hashPassphrase, MIN_PASSPHRASE_LENGTH } from './passphrase.js';
import type { Io } from './prompt.js';
import { randomPassword, scramVerifier } from './scram.js';
import { qualifiedName, quoteIdent, quoteOwnName, type Ident } from './sql.js';

export interface InitOptions {
  dir: string;
  cwd: string;
  databaseUrl?: string;
  passphrase?: string;
  tables?: string[];
  automatic: string[];
  acknowledgeTriggers: string[];
  acceptUnseenEffects: string[];
  rolePrefix: string;
  port: number;
  approver: string;
  retentionDays: number;
  client?: string;
  clientConfig?: string;
  apply: boolean;
  replace: boolean;
}

interface Statement {
  show: string;
  run: string;
}

class InitError extends Error {}

function splitName(value: string, parts: number, flag: string): string[] {
  const pieces = value.split('.');
  if (pieces.length !== parts || pieces.some((p) => p.length === 0)) {
    throw new InitError(`${flag} expects ${parts === 2 ? 'schema.table' : 'schema.table.name'}, got ${JSON.stringify(value)}.`);
  }
  return pieces;
}

const yes = (answer: string) => /^y(es)?$/i.test(answer.trim());

/** Column names that are often set by a trigger on every update. Only a suggestion; the developer decides. */
const AUTOMATIC_NAME = /^(updated|modified|changed)(_at|_on|_time)?$|^last_(updated|modified)(_at)?$|^(row_)?version$/i;

export async function runInit(options: InitOptions, io: Io): Promise<number> {
  try {
    return await init(options, io);
  } catch (error) {
    io.err(`chopmark init: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function init(options: InitOptions, io: Io): Promise<number> {
  const dir = resolve(options.dir);
  if (existsSync(configPath(dir)) && !options.replace) {
    throw new InitError(`${configPath(dir)} already exists. Pass --replace to set Chopmark up again (the old roles' passwords are replaced).`);
  }
  const roles = { reader: `${options.rolePrefix}_reader`, writer: `${options.rolePrefix}_writer` };
  quoteOwnName(roles.reader);
  quoteOwnName(roles.writer);

  // The connection string: from the environment, or a hidden prompt.
  let databaseUrl = options.databaseUrl;
  if (!databaseUrl) {
    if (!io.interactive) throw new InitError('No connection string. Set CHOPMARK_DATABASE_URL or run init in a terminal.');
    databaseUrl = await io.askHidden('Postgres connection string (postgres://user:password@host:port/database; hidden): ');
  }
  databaseUrl = databaseUrl.trim();
  if (!isPostgresUrl(databaseUrl)) throw new InitError('The connection string must be a postgres:// or postgresql:// URL.');

  let admin: pg.Client;
  try {
    admin = await openConnection(databaseUrl, { purpose: 'init' });
  } catch (error) {
    throw new InitError(`Could not connect to ${redact(databaseUrl)}: ${describeError(error)}`);
  }
  try {
    return await initWith(admin, databaseUrl, dir, roles, options, io);
  } finally {
    await closeQuietly(admin);
  }
}

async function initWith(admin: pg.Client, databaseUrl: string, dir: string, roles: { reader: string; writer: string }, options: InitOptions, io: Io): Promise<number> {
  const identity = await readIdentity(admin, databaseUrl);
  if (identity.serverVersionNum < 130000) throw new InitError(`Postgres ${identity.serverVersion} is too old; Chopmark needs 13 or later.`);
  const { serverVersionNum: _v, ...database } = identity;
  io.out(`Connected to ${database.label} (Postgres ${database.serverVersion}).`);

  // 1. Can this user create what Chopmark needs? Said before anything else is asked.
  const me = (await queryObjects(admin, `SELECT current_user AS name, r.rolsuper::text AS superuser, r.rolcreaterole::text AS createrole
      FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`))[0]!;
  const superuser = me.superuser === 'true';
  if (me.name === roles.reader || me.name === roles.writer) throw new InitError(`Connect as the database owner or an administrator, not as ${me.name}.`);
  const existing = await queryObjects(
    admin,
    `SELECT rolname AS name, (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)::text AS elevated
       FROM pg_catalog.pg_roles WHERE rolname = $1 OR rolname = $2`,
    [roles.reader, roles.writer],
  );
  const existingRoles = new Set(existing.map((r) => r.name ?? ''));
  const problems: string[] = [];
  const checks: string[] = [];
  if (!superuser && me.createrole !== 'true') {
    problems.push(`${me.name} cannot create roles. A superuser can allow it with: ALTER ROLE ${quoteIdent(me.name! as Ident)} CREATEROLE;`);
  } else {
    checks.push('can create roles');
  }
  for (const row of existing) {
    if (row.elevated === 'true') {
      problems.push(`role ${row.name} already exists with SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS; Chopmark will not run as such a role. Drop it or choose another --role-prefix.`);
    }
  }
  for (const role of existingRoles) {
    if (superuser) continue;
    const admins = await queryObjects(admin, `SELECT pg_catalog.pg_has_role(current_user, $1, 'USAGE WITH ADMIN OPTION')::text AS ok`, [role]);
    if (admins[0]?.ok !== 'true') problems.push(`role ${role} already exists and ${me.name} cannot change it (no ADMIN OPTION).`);
  }
  const schemaRows = await queryObjects(
    admin,
    `SELECT (SELECT n.oid::text FROM pg_catalog.pg_namespace n WHERE n.nspname = 'chopmark') AS schema_oid,
            pg_catalog.to_regclass('chopmark.applied')::text AS applied,
            pg_catalog.has_database_privilege(current_database(), 'CREATE')::text AS can_create_schema`,
  );
  const schemaInfo = schemaRows[0]!;
  if (!schemaInfo.schema_oid) {
    if (schemaInfo.can_create_schema !== 'true') problems.push(`${me.name} cannot create the schema "chopmark" (needs CREATE on database ${database.database}).`);
    else checks.push('can create the schema "chopmark"');
  } else {
    const own = await queryObjects(admin, `SELECT pg_catalog.has_schema_privilege('chopmark', 'CREATE')::text AS create_ok,
        pg_catalog.has_schema_privilege('chopmark', 'USAGE WITH GRANT OPTION')::text AS grant_ok`);
    if (own[0]?.create_ok !== 'true' || own[0]?.grant_ok !== 'true') problems.push(`the schema "chopmark" exists and ${me.name} cannot create in it or grant on it.`);
    else checks.push('can use the existing schema "chopmark"');
    if (schemaInfo.applied) {
      const grant = await queryObjects(admin, `SELECT pg_catalog.has_table_privilege('chopmark.applied', 'INSERT WITH GRANT OPTION')::text AS ok`);
      if (grant[0]?.ok !== 'true') problems.push(`chopmark.applied exists and ${me.name} cannot grant on it.`);
    }
  }
  io.out('');
  io.out(`Checking what ${me.name} can do:`);
  for (const line of checks) io.out(`  yes: ${line}`);
  for (const line of problems) io.out(`  NO:  ${line}`);
  if (problems.length > 0) {
    io.out('');
    io.out('Nothing was changed. Connect as a user who can do the above (the database owner usually can, with CREATEROLE).');
    return 1;
  }

  // 2. Which tables.
  const visible = await listTables(admin);
  let chosen: { schema: string; name: string }[];
  const askQuestions = io.interactive && options.tables === undefined;
  if (options.tables !== undefined) {
    chosen = options.tables.map((t) => {
      const [schema, name] = splitName(t, 2, '--tables');
      return { schema: schema!, name: name! };
    });
  } else if (io.interactive) {
    if (visible.length === 0) throw new InitError('This user can see no tables.');
    io.out('');
    io.out('Tables:');
    visible.forEach((t, i) => io.out(`  ${String(i + 1).padStart(3)}. ${tableLabel(t.schema, t.name)}${t.relkind === 'r' ? '' : ` (${t.relkind === 'v' ? 'view' : t.relkind === 'p' ? 'partitioned' : t.relkind === 'f' ? 'foreign' : 'materialized view'})`}`));
    const answer = await io.ask('Tables to give Chopmark (numbers or schema.table, separated by commas): ');
    chosen = [];
    for (const part of answer.split(',').map((p) => p.trim()).filter(Boolean)) {
      const byNumber = /^[0-9]+$/.test(part) ? visible[Number(part) - 1] : undefined;
      const byName = visible.find((t) => tableLabel(t.schema, t.name) === part);
      const table = byNumber ?? byName;
      if (!table) throw new InitError(`No table ${JSON.stringify(part)}.`);
      chosen.push({ schema: table.schema, name: table.name });
    }
  } else {
    throw new InitError('Name the tables with --tables schema.table,... (standard input is not a terminal).');
  }
  if (chosen.length === 0) throw new InitError('Choose at least one table.');
  const unique = new Map(chosen.map((t) => [tableLabel(t.schema, t.name), t]));

  // 3. Settings per table, and the compatibility report.
  const automatic = options.automatic.map((v) => splitName(v, 3, '--automatic'));
  const acknowledged = options.acknowledgeTriggers.map((v) => splitName(v, 3, '--acknowledge-trigger'));
  const accepted = options.acceptUnseenEffects.map((v) => splitName(v, 2, '--accept-unseen-effects'));
  const settingsList: TableSettings[] = [];
  const infos = new Map<string, TableInfo | null>();
  const reports = new Map<string, Compatibility>();
  for (const [label, t] of unique) {
    const info = await readTable(admin, t.schema, t.name);
    infos.set(label, info);
    const settings: TableSettings = {
      schema: t.schema,
      name: t.name,
      automaticColumns: automatic.filter(([s, n]) => s === t.schema && n === t.name).map(([, , c]) => c!),
      acknowledgedTriggers: acknowledged.filter(([s, n]) => s === t.schema && n === t.name).map(([, , c]) => c!),
      acceptUnseenEffects: accepted.some(([s, n]) => s === t.schema && n === t.name),
    };
    if (askQuestions && info) {
      for (const trigger of info.triggers.filter((tr) => tr.onUpdate && tr.rowLevel && !tr.constraint)) {
        if (settings.acknowledgedTriggers.includes(trigger.name)) continue;
        io.out('');
        io.out(`Trigger "${trigger.name}" on ${label} runs on every update:`);
        io.out(`  ${trigger.definition}`);
        io.out('  Chopmark cannot see inside it. The preview shows what it did, and apply checks it did the same.');
        if (yes(await io.ask('  Acknowledge it? Only if it changes nothing but the row being written. [y/N] '))) settings.acknowledgedTriggers.push(trigger.name);
      }
      const unseen = info.triggers.filter((tr) => tr.onUpdate && (!tr.rowLevel || tr.constraint));
      if (unseen.length > 0 && !settings.acceptUnseenEffects) {
        io.out('');
        io.out(`${label} has statement-level or constraint triggers (${unseen.map((u) => u.name).join(', ')}). Their effects are not shown in a review.`);
        settings.acceptUnseenEffects = yes(await io.ask('  Accept unseen effects for this table? This is printed on every review of it. [y/N] '));
      }
      if (settings.acknowledgedTriggers.length > 0 && settings.automaticColumns.length === 0) {
        const suggested = info.columns.filter((c) => AUTOMATIC_NAME.test(c.name)).map((c) => c.name);
        const answer = await io.ask(
          `  Columns of ${label} the database sets by itself on every update (comma-separated, Enter for none)${suggested.length ? ` [likely: ${suggested.join(', ')}]` : ''}: `,
        );
        settings.automaticColumns = answer.split(',').map((a) => a.trim()).filter(Boolean);
      }
    }
    settingsList.push(settings);
    reports.set(label, compatibility(info, settings));
  }

  io.out('');
  io.out('Compatibility report');
  for (const settings of settingsList) {
    const label = tableLabel(settings.schema, settings.name);
    const report = reports.get(label)!;
    io.out(`  ${label}: ${report.supported ? 'supported' : 'NOT SUPPORTED (the agent can read it; Chopmark will refuse changes to it)'}`);
    for (const reason of report.reasons) io.out(`    - ${reason}`);
    for (const warning of report.warnings) io.out(`    ! ${warning}`);
    if (settings.automaticColumns.length > 0) io.out(`    automatic columns: ${settings.automaticColumns.join(', ')} (checked before writing; set by the database at write time)`);
    if (settings.acknowledgedTriggers.length > 0) io.out(`    acknowledged triggers: ${settings.acknowledgedTriggers.join(', ')}`);
    for (const [column, why] of Object.entries(report.lockedColumns)) io.out(`    column "${column}" cannot be changed: ${why}`);
    if (report.unacknowledgedTriggers.length > 0) {
      io.out(`    to acknowledge: ${report.unacknowledgedTriggers.map((n) => `--acknowledge-trigger ${label}.${n}`).join(' ')}`);
    }
    const info = infos.get(label);
    const updateTriggers = info?.triggers.filter((tr) => tr.onUpdate && tr.rowLevel) ?? [];
    const candidates = (info?.columns ?? [])
      .filter((c) => AUTOMATIC_NAME.test(c.name) && !settings.automaticColumns.includes(c.name))
      .map((c) => c.name);
    if (updateTriggers.length > 0 && candidates.length > 0) {
      io.out(`    possible automatic columns (set by a trigger on every update?): ${candidates.map((c) => `--automatic ${label}.${c}`).join(' ')}`);
    }
  }

  // 4. Can this user grant what the roles need on these tables?
  const grantProblems: string[] = [];
  const schemasNeedingUsage = new Map<string, Ident>();
  for (const settings of settingsList) {
    const label = tableLabel(settings.schema, settings.name);
    const info = infos.get(label);
    if (!info) continue;
    const supported = reports.get(label)!.supported;
    const privileges = await queryObjects(
      admin,
      `SELECT pg_catalog.has_table_privilege($1::oid, 'SELECT WITH GRANT OPTION')::text AS sel,
              pg_catalog.has_table_privilege($1::oid, 'UPDATE WITH GRANT OPTION')::text AS upd`,
      [info.oid],
    );
    if (privileges[0]?.sel !== 'true') grantProblems.push(`cannot grant SELECT on ${label}`);
    if (supported && privileges[0]?.upd !== 'true') grantProblems.push(`cannot grant UPDATE on ${label}`);
    const usage = await queryObjects(
      admin,
      `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
                       WHERE n.nspname = $1 AND a.grantee = 0 AND a.privilege_type = 'USAGE')::text AS public_usage,
              pg_catalog.has_schema_privilege($1, 'USAGE WITH GRANT OPTION')::text AS can_grant`,
      [settings.schema],
    );
    if (usage[0]?.public_usage !== 'true') {
      if (usage[0]?.can_grant !== 'true') grantProblems.push(`cannot grant USAGE on schema ${settings.schema}`);
      schemasNeedingUsage.set(settings.schema, info.schema);
    }
  }
  const connect = await queryObjects(
    admin,
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_database d, pg_catalog.aclexplode(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
                     WHERE d.datname = current_database() AND a.grantee = 0 AND a.privilege_type = 'CONNECT')::text AS public_connect,
            pg_catalog.has_database_privilege(current_database(), 'CONNECT WITH GRANT OPTION')::text AS can_grant`,
  );
  const grantConnect = connect[0]?.public_connect !== 'true';
  if (grantConnect && connect[0]?.can_grant !== 'true') grantProblems.push(`cannot grant CONNECT on database ${database.database}`);
  if (grantProblems.length > 0) {
    io.out('');
    for (const p of grantProblems) io.out(`  NO:  ${me.name} ${p}`);
    io.out('Nothing was changed. Run init as the owner of these tables, or a user holding these privileges WITH GRANT OPTION.');
    return 1;
  }

  // 5. The SQL, shown in full and run only after "apply".
  const readerPassword = randomPassword();
  const writerPassword = randomPassword();
  const statements = await buildStatements(admin, {
    roles,
    existingRoles,
    passwords: { [roles.reader]: readerPassword, [roles.writer]: writerPassword },
    database: database.database,
    grantConnect,
    schemas: [...schemasNeedingUsage.values()],
    tables: settingsList.map((s) => {
      const info = infos.get(tableLabel(s.schema, s.name));
      return info ? { info, writable: reports.get(tableLabel(s.schema, s.name))!.supported } : null;
    }).filter((x): x is { info: TableInfo; writable: boolean } => x !== null),
  });
  io.out('');
  io.out('Chopmark will run this SQL as ' + me.name + ':');
  io.out('');
  for (const statement of statements) io.out(`  ${statement.show};`);
  io.out('');
  if (!options.apply) {
    let answer: string;
    try {
      answer = await io.ask('Type apply to run it, anything else to stop: ');
    } catch {
      throw new InitError('No answer was typed. Nothing was changed. (Pass --apply to run the SQL without being asked.)');
    }
    if (answer !== 'apply') {
      io.out('Nothing was changed.');
      return 1;
    }
  }
  try {
    await admin.query('BEGIN');
    for (const statement of statements) await admin.query(statement.run);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => {});
    throw new InitError(`The SQL failed and was rolled back: ${describeError(error)}`);
  }
  io.out('Done: roles, grants and chopmark.applied are in place.');

  // 6. The roles must be able to log in.
  const readerUrl = withCredentials(databaseUrl, roles.reader, readerPassword);
  const writerUrl = withCredentials(databaseUrl, roles.writer, writerPassword);
  for (const [role, url] of [[roles.reader, readerUrl], [roles.writer, writerUrl]] as const) {
    try {
      const client = await openConnection(url, { purpose: 'init check' });
      await closeQuietly(client);
    } catch (error) {
      throw new InitError(
        `The role ${role} was created but cannot log in: ${describeError(error)}. ` +
          'The server must accept password (SCRAM) logins for it from this machine (see pg_hba.conf). Fix that, then run init again with --replace.',
      );
    }
  }

  // 7. The approval passphrase, stored only as a slow salted hash.
  let passphrase = options.passphrase;
  if (passphrase === undefined) {
    if (!io.interactive) throw new InitError('No passphrase. Set CHOPMARK_PASSPHRASE or run init in a terminal.');
    io.out('');
    io.out(`Choose the approval passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters). You type it on the review page to approve a change.`);
    passphrase = await io.askHidden('Passphrase: ');
    const again = await io.askHidden('Passphrase again: ');
    if (again !== passphrase) throw new InitError('The two passphrases differ. Run init again with --replace.');
  }
  const passphraseHash = await hashPassphrase(passphrase);

  // 8. Configuration.
  const token = randomBytes(32).toString('base64url');
  const config: Config = {
    version: 1,
    createdAt: new Date().toISOString(),
    database,
    readerUrl,
    writerUrl,
    roles,
    tables: settingsList,
    port: options.port,
    tokenSha256: createHash('sha256').update(token, 'utf8').digest('hex'),
    passphrase: passphraseHash,
    approverLabel: options.approver,
    retentionDays: options.retentionDays,
    limits: limitsWithEnvironment({ ...DEFAULT_LIMITS }),
  };
  saveConfig(dir, config);
  io.out('');
  io.out(`Configuration written to ${configPath(dir)} (it holds the roles' passwords; keep it private).`);

  // 9. The MCP client configuration.
  const mcpUrl = `http://localhost:${options.port}/mcp`;
  if (options.client === 'claude') {
    const path = resolve(options.cwd, options.clientConfig ?? '.mcp.json');
    let current: { mcpServers?: Record<string, unknown> } = {};
    if (existsSync(path)) {
      try {
        current = JSON.parse(readFileSync(path, 'utf8')) as typeof current;
      } catch {
        throw new InitError(`${path} exists but is not JSON; not changing it.`);
      }
    }
    current.mcpServers = { ...(current.mcpServers ?? {}), chopmark: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } };
    if (existsSync(path)) writeFileAtomic(path, JSON.stringify(current, null, 2) + '\n');
    else writeFileSync(path, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 });
    io.out(`Claude Code configuration written to ${path} (server "chopmark").`);
    io.out('  It contains the agent token, which allows reading and proposing on this machine. Do not commit it.');
  } else {
    io.out('');
    io.out('MCP client settings (shown once):');
    io.out(`  URL:    ${mcpUrl}`);
    io.out(`  Header: Authorization: Bearer ${token}`);
  }
  io.out('');
  io.out(`Next: chopmark serve${options.dir === join(options.cwd, '.chopmark') ? '' : ` --dir ${dir}`}`);
  return 0;
}

interface BuildInput {
  roles: { reader: string; writer: string };
  existingRoles: Set<string>;
  passwords: Record<string, string>;
  database: string;
  grantConnect: boolean;
  schemas: Ident[];
  tables: { info: TableInfo; writable: boolean }[];
}

async function buildStatements(admin: pg.Client, input: BuildInput): Promise<Statement[]> {
  const out: Statement[] = [];
  const plain = (sql: string) => out.push({ show: sql, run: sql });
  const reader = quoteOwnName(input.roles.reader);
  const writer = quoteOwnName(input.roles.writer);
  const attributes = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';

  for (const role of [input.roles.reader, input.roles.writer]) {
    // An existing role was checked to have none of the elevated attributes; Postgres 16 lets only a
    // superuser restate them, so ALTER sets just the login, inheritance and password.
    const verb = input.existingRoles.has(role) ? 'ALTER' : 'CREATE';
    const roleAttributes = verb === 'CREATE' ? attributes : 'LOGIN NOINHERIT';
    const verifier = scramVerifier(input.passwords[role]!);
    out.push({
      show: `${verb} ROLE ${quoteOwnName(role)} WITH ${roleAttributes} PASSWORD '(a SCRAM-SHA-256 verifier; the password is stored only in Chopmark's configuration)'`,
      run: `${verb} ROLE ${quoteOwnName(role)} WITH ${roleAttributes} PASSWORD '${verifier}'`,
    });
    if (input.existingRoles.has(role)) {
      const granted = await queryObjects(
        admin,
        `SELECT DISTINCT n.nspname AS schema, c.relname AS name
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
          WHERE a.grantee = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = $1)
            AND NOT (n.nspname = 'chopmark' AND c.relname = 'applied')
          ORDER BY 1, 2`,
        [role],
      );
      for (const g of granted) plain(`REVOKE ALL ON TABLE ${qualifiedName(g.schema as Ident, g.name as Ident)} FROM ${quoteOwnName(role)}`);
    }
  }
  if (input.grantConnect) plain(`GRANT CONNECT ON DATABASE ${quoteIdent(input.database as Ident)} TO ${reader}, ${writer}`);
  for (const schema of input.schemas) plain(`GRANT USAGE ON SCHEMA ${quoteIdent(schema)} TO ${reader}, ${writer}`);
  for (const { info, writable } of input.tables) {
    const table = qualifiedName(info.schema, info.name);
    plain(`GRANT SELECT ON TABLE ${table} TO ${reader}`);
    if (writable) plain(`GRANT SELECT, UPDATE ON TABLE ${table} TO ${writer}`);
  }
  plain('CREATE SCHEMA IF NOT EXISTS chopmark');
  plain('REVOKE ALL ON SCHEMA chopmark FROM PUBLIC');
  plain(
    `CREATE TABLE IF NOT EXISTS chopmark.applied (
     change_id  text PRIMARY KEY,
     digest     text NOT NULL,
     applied_at timestamptz NOT NULL DEFAULT now(),
     approver   text NOT NULL,
     xact_id    xid8 NOT NULL DEFAULT pg_current_xact_id()
   )`,
  );
  plain("COMMENT ON TABLE chopmark.applied IS 'One row per change Chopmark applied, written in the same transaction as the change.'");
  plain('REVOKE ALL ON TABLE chopmark.applied FROM PUBLIC');
  plain(`REVOKE ALL ON TABLE chopmark.applied FROM ${reader}`);
  plain(`REVOKE ALL ON SCHEMA chopmark FROM ${reader}`);
  plain(`GRANT USAGE ON SCHEMA chopmark TO ${writer}`);
  plain(`REVOKE ALL ON TABLE chopmark.applied FROM ${writer}`);
  plain(`GRANT INSERT, SELECT ON TABLE chopmark.applied TO ${writer}`);
  return out;
}
