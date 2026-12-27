// The client entries that README.md and docs/INTERFACE.md give for starting `chopmark mcp`: the
// JSON and TOML settings, the `claude mcp add` command, and the one-click install links, decoded.
// tools/listing-versions.mjs and tools/plugin-launch.test.mjs read them from here.
//
// A client may start a server in the open project's folder, and there npx lets the project's files
// choose what runs (docs/DESIGN.md, 32.3). So an entry that uses npx has one form: a shell that
// goes to / first.

/** The arguments of /bin/sh in an entry that uses npx. */
export const safeArgs = (version) => ['-c', `cd / && exec npx -y chopmark@${version} mcp`];

/** The words of a shell command line, single and double quotes removed; no other shell syntax is read. */
const words = (line) => [...line.matchAll(/(?:'[^']*'|"[^"]*"|[^\s'"])+/g)].map((m) => m[0].replace(/'([^']*)'|"([^"]*)"/g, (_, a, b) => a ?? b));

/**
 * `claude mcp add ...` as Claude Code reads it: --env takes every word up to the next option, so a
 * name that follows it is taken for one more variable.
 */
function claudeAdd(line) {
  const all = words(line);
  const dashes = all.indexOf('--');
  const before = all.slice(3, dashes < 0 ? undefined : dashes);
  const env = {};
  const names = [];
  for (let i = 0; i < before.length; i++) {
    if (before[i] === '--env' || before[i] === '-e') {
      while (i + 1 < before.length && !before[i + 1].startsWith('-')) {
        const [, key, value] = /^([^=]+)=(.*)$/.exec(before[++i]) ?? [];
        if (key === undefined) throw new Error(`Claude Code reads ${JSON.stringify(before[i])} as a variable of --env: ${line}`);
        env[key] = value;
      }
    } else if (before[i].startsWith('-')) i += 1;
    else names.push(before[i]);
  }
  const [command, ...args] = dashes < 0 ? [] : all.slice(dashes + 1);
  return { name: names[0], server: { command, args, env } };
}

/** Every entry of a document: where it stands, the server's name, its settings, and the inputs beside them. */
export function docEntries(text) {
  const found = [];
  const add = (where, name, server, inputs) => found.push({ where, name, server, ...(inputs ? { inputs } : {}) });
  for (const [, language, block] of text.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)) {
    if (language === 'json') {
      let value;
      try {
        value = JSON.parse(block);
      } catch {
        continue; // Not settings: the check of what is left of npx still reads its text.
      }
      const servers = value.mcpServers ?? value.servers ?? {};
      for (const [name, server] of Object.entries(servers)) add(value.servers ? 'servers, json' : 'mcpServers, json', name, server, value.inputs);
    } else if (language === 'toml') {
      for (const [, name, body] of block.matchAll(/^\[mcp_servers\.(\w+)\]\n((?:(?!\[).*\n?)*)/gm)) {
        const server = Object.fromEntries([...body.matchAll(/^(\w+) = (.+)$/gm)].map(([, key, value]) => [key, JSON.parse(value)]));
        add('mcp_servers, toml', name, server);
      }
    } else {
      for (const line of block.split('\n').filter((l) => l.startsWith('claude mcp add '))) {
        const { name, server } = claudeAdd(line);
        add('claude mcp add', name, server);
      }
    }
  }
  for (const [, href] of text.matchAll(/href="([^"]*(?:mcp\/install|install-mcp)[^"]*)"/g)) {
    const query = new URL(href.replaceAll('&amp;', '&')).searchParams;
    const config = query.get('config') ?? '';
    if (href.includes('/install-mcp')) add('link, base64', query.get('name'), JSON.parse(Buffer.from(config, 'base64').toString('utf8')));
    else add('link, URL-encoded', query.get('name'), JSON.parse(config), JSON.parse(query.get('inputs') ?? 'null'));
  }
  return found;
}

/**
 * The one line that may start npx in the reader's own folder: a person types it, no client starts
 * it, and the README says to run it from a folder you trust (docs/DESIGN.md, section 37). Allowed
 * only as a whole line of a shell block; the same words anywhere else are still reported.
 */
const TYPED = 'npx -y chopmark demo';
const withoutTyped = (text) => text.replace(/^```sh\n[\s\S]*?^```$/gm, (block) => block.split('\n').filter((line) => line !== TYPED).join('\n'));

/** What is wrong with a document's entries, each as a line; nothing when all is well. */
export function wrongEntries(text, version) {
  let entries;
  try {
    entries = docEntries(text);
  } catch (e) {
    return [`an entry cannot be read: ${e.message}`];
  }
  const wrong = [];
  const safe = safeArgs(version);
  for (const { where, name, server } of entries) {
    if (name !== 'chopmark') wrong.push(`${where}: the server's name is ${JSON.stringify(name)}`);
    const given = JSON.stringify([server.command, server.args]);
    const direct = given === JSON.stringify(['chopmark', ['mcp']]);
    const http = server.type === 'http' && server.command === undefined;
    if (!http && !direct && given !== JSON.stringify(['/bin/sh', safe])) wrong.push(`${where}: starts ${given}, not /bin/sh with ${JSON.stringify(safe)}`);
  }
  if (!entries.some(({ server }) => server.command === '/bin/sh')) wrong.push('no entry that uses npx was found');
  // What the entries above do not hold: another version, or npx started in another way.
  const rest = withoutTyped(text).replaceAll(safe[1], '');
  for (const [said] of rest.matchAll(/chopmark@\d[\w.-]*|npx["',\s]+(?:args[^\n]*)?-y[^\n`]*|command"?\s*[:=]\s*"npx"/g)) wrong.push(`${JSON.stringify(said)} stands outside an entry of that form`);
  return wrong;
}
