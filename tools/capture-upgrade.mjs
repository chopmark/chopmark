// Cases REF-5 and REF-9 of the refactor's proof (plan section 8.1): an install made by the
// 0.3.0 release and served by the build under test, and an install made by the build under
// test and served by 0.3.0. Each case has checks that must hold whatever the baseline says,
// and what the person and the agent see, normalised, for comparison with the baseline.
//
// REF-5, with 0.3.0: init; propose three changes; approve one (applied); approve another
//   while the proxy holds its COMMIT and new connections are cut off in the same turn
//   (0.3.0 saves the outcome as unknown and its recovery cannot reach the database), then
//   let the COMMIT through; stop. Then the build under test serves the same folder:
//   - the pending change's approval form carries the digest 0.3.0 stored, and it applies;
//   - recovery resolves the unknown one to applied, from the marker, taking the same
//     advisory lock key 0.3.0's apply took (read from the server's statement log);
//   - History lists the applied one, and its page shows the receipt.
// REF-9: the build under test makes the install and one pending change; 0.3.0 serves the
//   folder, and the change is approved there and applies. Since ruling P2-A1 (second Postgres
//   round of 0.4.0) a build whose init adds the seal column is refused by 0.3.0: then the case
//   records what 0.3.0 printed and its later checks as failed, and the proof's list of expected
//   differences ("downgrade") says that is the expected result.
//
//   node tools/capture-upgrade.mjs --binary <path> --earlier <0.3.0 binary> --out <file.json.gz> [--raw <dir>]

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { displayTimes, KnownValues, Namer, normalizeText, parsePostgresLog, sessionEvents, shortForms } from './normalize-capture.mjs';
import { addBinary, sha256File } from './capture-suite.mjs';

const PASSPHRASE = 'tests approve with this passphrase';
const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, name text NOT NULL, plan text NOT NULL);
INSERT INTO customers VALUES (1, 'Ada', 'free'), (2, 'Grace', 'free'), (3, 'Linus', 'free');
`;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function helpers(raw) {
  process.env.CHOPMARK_TEST_CAPTURE = join(raw, 'capture');
  process.env.CHOPMARK_TEST_CAPTURE_NAME = 'capture-upgrade.mjs';
  const chopmark = await import('../conformance/test/helpers/chopmark.ts');
  const cluster = await import('../conformance/test/helpers/cluster.ts');
  const proxy = await import('../conformance/test/helpers/proxy.ts');
  return { ...chopmark, ...cluster, ...proxy };
}

/** One install in a fresh cluster, made by `binary`, reached through a proxy. */
async function install(h, binary, name) {
  const cluster = await h.startCluster();
  const appUrl = await h.createAppDatabase(cluster, 'app', SCHEMA);
  const proxy = new h.FaultProxy(cluster.port);
  const proxyPort = await proxy.start();
  const project = join(cluster.dir, 'project');
  mkdirSync(project, { recursive: true });
  const dir = join(project, '.chopmark');
  const port = await h.freePort();
  process.env.CHOPMARK_TEST_COMMAND = binary;
  const init = await h.runCli(
    ['init', '--dir', dir, '--tables', 'public.customers', '--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply'],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: appUrl.replace(`:${cluster.port}/`, `:${proxyPort}/`), CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  if (init.code !== 0) throw new Error(`${name}: init failed:\n${init.stdout}\n${init.stderr}`);
  const token = /Bearer ([A-Za-z0-9_-]+)/.exec(readFileSync(join(project, '.mcp.json'), 'utf8'))[1];
  return { cluster, proxy, project, dir, port, token, init };
}

async function serve(h, binary, inst) {
  process.env.CHOPMARK_TEST_COMMAND = binary;
  const server = await h.startServer({ cwd: inst.project, dir: inst.dir, port: inst.port });
  const agent = await h.connectAgent(server.base, inst.token);
  const browser = await h.Browser.unlocked(inst.port, PASSPHRASE);
  return { server, agent, browser };
}

const propose = (agent, id, plan, reason) => agent.call('propose', { table: 'public.customers', reason, operations: [{ key: { id }, set: { plan } }] });

async function ref5(h, binary, earlier) {
  const checks = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  const items = [];
  const inst = await install(h, earlier, 'REF-5');
  let running = null;
  try {
    // 0.3.0 makes the install and the three changes.
    running = await serve(h, earlier, inst);
    const pending = await propose(running.agent, '1', 'pro', 'Left pending under 0.3.0; approved after the upgrade.');
    const unknown = await propose(running.agent, '2', 'team', 'Approved under 0.3.0; the reply to COMMIT is lost.');
    const applied = await propose(running.agent, '3', 'pro', 'Approved and applied under 0.3.0.');
    check('0.3.0 applies a change', (await running.browser.decide(applied.change_id, 'approve', PASSPHRASE)).status === 303);
    await h.waitFor('0.3.0 to apply', async () => (await running.agent.call('status', { change_id: applied.change_id })).status === 'applied');
    const nowhere = await h.freePort();
    const fired = inst.proxy.arm('COMMIT', 'hold').then((info) => {
      inst.proxy.retarget(nowhere);
      return info;
    });
    check('0.3.0 takes the approval of the change whose reply is lost', (await running.browser.decide(unknown.change_id, 'approve', PASSPHRASE)).status === 303);
    await fired;
    const st = await h.waitFor('0.3.0 to save the outcome as unknown', async () => {
      const s = await running.agent.call('status', { change_id: unknown.change_id });
      return s.status === 'unknown' ? s : undefined;
    });
    check('0.3.0 saved the outcome as unknown', st.status === 'unknown', st.status);
    inst.proxy.release('forward');
    const db = await inst.cluster.connect('app');
    await h.waitFor('the held COMMIT to commit', async () => (await db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [unknown.change_id])).rows[0].n === '1');
    check('the change whose reply was lost committed', (await db.query('SELECT plan FROM customers WHERE id = 2')).rows[0].plan === 'team');
    check('0.3.0 still has it unknown when it stops', (await running.agent.call('status', { change_id: unknown.change_id })).status === 'unknown');
    await running.agent.close().catch(() => {});
    await running.server.stop();
    running = null;
    const storedDigest = JSON.parse(readFileSync(join(inst.dir, 'changes', `${pending.change_id}.json`), 'utf8')).digest;

    // The build under test serves the same folder.
    inst.proxy.retarget(inst.cluster.port);
    running = await serve(h, binary, inst);
    items.push({ name: 'serve: the ready lines', value: running.server.output() });
    const recovered = await h.waitFor('recovery to resolve the unknown change', async () => {
      const s = await running.agent.call('status', { change_id: unknown.change_id });
      return s.status !== 'unknown' ? s : undefined;
    });
    check('recovery resolves the unknown change to applied', recovered.status === 'applied', `${recovered.status}: ${recovered.status_reason}`);
    check('recovery learned it from the marker', recovered.receipt?.execution?.learned_from === 'recovery', recovered.receipt?.execution?.learned_from);
    const form = await running.browser.open(pending.change_id, '?decide=approve');
    check("the pending change's approval form carries the digest 0.3.0 stored", form.digest === storedDigest, `${form.digest} / ${storedDigest}`);
    check('the pending change is approved', (await running.browser.decide(pending.change_id, 'approve', PASSPHRASE)).status === 303);
    const done = await h.waitFor('the pending change to apply', async () => {
      const s = await running.agent.call('status', { change_id: pending.change_id });
      return ['applied', 'stale', 'failed', 'not_applied', 'unknown'].includes(s.status) ? s : undefined;
    });
    check('the pending change applies', done.status === 'applied', `${done.status}: ${done.status_reason}`);
    check('its row changed', (await db.query('SELECT plan FROM customers WHERE id = 1')).rows[0].plan === 'pro');
    const history = await running.browser.get(running.browser.path('/history'));
    check('History lists the change 0.3.0 applied', history.text.includes(applied.change_id.slice(0, 8)));
    const page = await running.browser.open(applied.change_id, '?in=history');
    check("its page shows the receipt's transaction", /Transaction/.test(page.html) && page.html.includes(JSON.parse(readFileSync(join(inst.dir, 'changes', `${applied.change_id}.json`), 'utf8')).execution.transactionId));
    for (const [label, id] of [['pending, then approved', pending.change_id], ['unknown, then recovered', unknown.change_id], ['applied by 0.3.0', applied.change_id]]) {
      items.push({ name: `status: ${label}`, value: (await running.agent.raw('status', { change_id: id })).text });
      items.push({ name: `page: ${label}`, value: (await running.browser.open(id, '?in=history')).html });
    }
    items.push({ name: 'page: History', value: history.text });
    await db.end();

    // The advisory lock key: what 0.3.0's apply took, and what recovery took (statement log).
    const { sessions } = parsePostgresLog(readFileSync(inst.cluster.logFile, 'utf8'));
    const keysOf = (application) =>
      sessions
        .filter((s) => s.application === application && s.lines.some((l) => l.text.includes(unknown.change_id)))
        .map((s) => sessionEvents(s.lines).filter((e) => /pg_advisory/.test(e)).map((e) => /\$1 = '(-?\d+)'/.exec(e)?.[1]));
    const applyKeys = keysOf('chopmark apply').flat();
    const recoveryKeys = keysOf('chopmark recovery').flat();
    check("0.3.0's apply took one advisory lock key", applyKeys.length === 1 && applyKeys[0], applyKeys.join(', '));
    check('recovery took the same key', recoveryKeys.length >= 1 && recoveryKeys.every((k) => k === applyKeys[0]), `apply ${applyKeys.join(', ')}; recovery ${recoveryKeys.join(', ')}`);
    await running.agent.close().catch(() => {});
    await running.server.stop();
    items.push({ name: 'serve: everything it printed', value: running.server.output() });
    running = null;
    return { checks, items, known: knownOf(inst) };
  } finally {
    await running?.agent.close().catch(() => {});
    await running?.server.stop().catch(() => {});
    await inst.proxy.stop();
    inst.cluster.stop();
  }
}

async function ref9(h, binary, earlier) {
  const checks = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  const items = [];
  const inst = await install(h, binary, 'REF-9');
  items.push({ name: 'init by the build under test', value: inst.init.stdout + inst.init.stderr });
  let running = null;
  try {
    running = await serve(h, binary, inst);
    const pending = await propose(running.agent, '1', 'pro', 'Proposed by the build under test, approved under 0.3.0.');
    await running.agent.close().catch(() => {});
    await running.server.stop();
    running = null;
    // Ruling P2-A1 (second Postgres round of 0.4.0): once the build has made the installation,
    // release 0.3.0 refuses it. When 0.3.0's serve ends before its ready line, the item is what
    // it printed, the five later checks are recorded failed, and nothing more is run.
    const refused = await refusedByEarlier(earlier, inst);
    if (refused !== null) {
      items.push({ name: '0.3.0 serve: the ready lines', value: refused });
      for (const name of ['0.3.0 loads the configuration and starts', '0.3.0 loads the record as pending', '0.3.0 takes the approval', '0.3.0 applies the change', 'its row changed']) {
        check(name, false, '0.3.0 did not start');
      }
      return { checks, items, known: knownOf(inst) };
    }
    running = await serve(h, earlier, inst);
    items.push({ name: '0.3.0 serve: the ready lines', value: running.server.output() });
    check('0.3.0 loads the configuration and starts', /Review page:/.test(running.server.output()));
    const before = await running.agent.call('status', { change_id: pending.change_id });
    check('0.3.0 loads the record as pending', before.status === 'pending', before.status);
    check('0.3.0 takes the approval', (await running.browser.decide(pending.change_id, 'approve', PASSPHRASE)).status === 303);
    const done = await h.waitFor('0.3.0 to apply', async () => {
      const s = await running.agent.call('status', { change_id: pending.change_id });
      return s.status === 'pending' || s.status === 'approved' ? undefined : s;
    });
    check('0.3.0 applies the change', done.status === 'applied', `${done.status}: ${done.status_reason}`);
    const db = await inst.cluster.connect('app');
    check('its row changed', (await db.query('SELECT plan FROM customers WHERE id = 1')).rows[0].plan === 'pro');
    await db.end();
    items.push({ name: '0.3.0 status', value: (await running.agent.raw('status', { change_id: pending.change_id })).text });
    await running.agent.close().catch(() => {});
    await running.server.stop();
    running = null;
    return { checks, items, known: knownOf(inst) };
  } finally {
    await running?.agent.close().catch(() => {});
    await running?.server.stop().catch(() => {});
    await inst.proxy.stop();
    inst.cluster.stop();
  }
}

/**
 * Starts `earlier`'s serve on the install once, on its own, and waits until it prints its ready
 * line or ends. Ended first: what it printed (standard output, then standard error, each read
 * whole). Started: it is stopped at once, and null is returned.
 */
async function refusedByEarlier(earlier, inst) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CHOPMARK_')) env[k] = v;
  return await new Promise((resolve, reject) => {
    const child = spawn(earlier, ['serve', '--dir', inst.dir, '--port', String(inst.port)], { cwd: inst.project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let started = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      if (!started && /Review page: \S+\n/.test(stdout)) {
        started = true;
        child.kill('SIGTERM');
      }
    });
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    // 'close', not 'exit': every byte of both pipes has been read by then.
    child.on('close', (code) => {
      clearTimeout(timer);
      if (started) resolve(null);
      else if (code === null) reject(new Error(`0.3.0's serve neither started nor ended within 30 s:\n${stdout}${stderr}`));
      else resolve(stdout + stderr);
    });
  });
}

function knownOf(inst) {
  return [readFileSync(join(inst.dir, 'config.json'), 'utf8'), readFileSync(join(inst.project, '.mcp.json'), 'utf8'), String(inst.proxy.port), String(inst.cluster.port)];
}

/**
 * A case's capture, normalised. Its changes are named by what the case did with them, read
 * from the status answers it holds ("status: <what>"); the build's own path is named; any
 * other numbered value is numbered within its item.
 */
function normalizeCase(result, window, binary) {
  const known = new KnownValues();
  addBinary(known, binary);
  for (const { name, value } of result.items) {
    const m = /^(?:0\.3\.0 )?status(?:: (.*))?$/.exec(name);
    if (!m) continue;
    try {
      const id = JSON.parse(value).change_id;
      if (id) {
        known.add(id, `change: ${m[1] ?? 'the one change'}`);
        known.add(id.slice(0, 8), `change: ${m[1] ?? 'the one change'}:short`);
      }
    } catch {}
  }
  known.fromConfig(result.known[0]);
  known.fromClientFile(result.known[1]);
  known.add(result.known[2], 'proxy-port');
  known.add(result.known[3], 'cluster-port');
  const items = {};
  for (const { name, value } of result.items) {
    const namer = new Namer();
    items[name] = displayTimes(shortForms(normalizeText(value, { namer, known, window }), namer), window)
      .replace(/name="csrf" value="[^"]*"/g, 'name="csrf" value="<csrf>"')
      .replace(/(Round trip<\/div><div class="fact-v[^"]*">)\d+ ms\b/g, '$1<ms> ms')
      .replace(/\/s\/[A-Za-z0-9_-]{16,}\//g, '/s/<private-path>/')
      .replace(/></g, '>\u23ce\n<');
  }
  return { checks: result.checks, items };
}

export async function runUpgrade({ binary, earlier, raw }) {
  mkdirSync(raw, { recursive: true });
  const h = await helpers(raw);
  const started = Date.now();
  const out = { case: 'upgrade', meta: { binary, earlier, started } };
  for (const [name, run] of [
    ['REF-5', ref5],
    ['REF-9', ref9],
  ]) {
    const t = Date.now();
    try {
      out[name] = { ...(await run(h, binary, earlier)), window: { start: t, end: Date.now() } };
    } catch (error) {
      out[name] = { checks: [{ name: 'the case ran to its end', ok: false, detail: String(error?.stack ?? error) }], items: [], known: ['', '', '', ''], window: { start: t, end: Date.now() } };
    }
  }
  out.meta.ended = Date.now();
  writeFileSync(join(raw, 'raw.json'), JSON.stringify(out));
  return out;
}

/** Both cases of a raw run, normalised. */
export function normalizeUpgrade(raw) {
  const out = { case: 'upgrade', meta: raw.meta };
  for (const name of ['REF-5', 'REF-9']) out[name] = normalizeCase(raw[name], raw[name].window, raw.meta.binary);
  return out;
}

export const packUpgrade = (v) => gzipSync(JSON.stringify(v), { level: 9 });
export const unpackUpgrade = (b) => JSON.parse(gunzipSync(b).toString('utf8'));

if (import.meta.url === `file://${process.argv[1]}`) {
  const binary = arg('--binary');
  const earlier = arg('--earlier') ?? join(homedir(), '.cache', 'chopmark-test', 'chopmark-0.3.0');
  const out = arg('--out');
  if (!binary || !out || !existsSync(earlier)) {
    console.error('usage: node tools/capture-upgrade.mjs --binary <path> --earlier <0.3.0 binary> --out <file.json.gz>');
    process.exit(2);
  }
  let raw = arg('--from-raw');
  let rawResult;
  if (raw) rawResult = JSON.parse(readFileSync(join(raw, 'raw.json'), 'utf8'));
  else {
    raw = arg('--raw') ?? join(dirname(out), 'raw-upgrade');
    rmSync(raw, { recursive: true, force: true });
    rawResult = await runUpgrade({ binary, earlier, raw });
  }
  const result = normalizeUpgrade(rawResult);
  result.meta.binarySha256 = sha256File(binary);
  result.meta.earlierSha256 = sha256File(earlier);
  writeFileSync(out, packUpgrade(result));
  for (const c of ['REF-5', 'REF-9']) for (const k of result[c].checks) console.error(`${c} ${k.ok ? 'ok ' : 'NOT'} ${k.name}${k.ok ? '' : `: ${k.detail}`}`);
}
