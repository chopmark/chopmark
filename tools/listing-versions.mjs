// Checks that the files the MCP directories read name the version in Cargo.toml, and that the
// npm launcher's mcpName is the registry name in server.json. CI runs it on every push.
//
//   node tools/listing-versions.mjs
//
// It also checks the lock file beside the Claude plugin (plugins/claude/package-lock.json): it
// must agree with plugins/claude/package.json and lock every platform package at one version.
// That version can only be locked once it is public on npm, so a lock that still names the
// version before is said, not failed.
//
// The entries people copy from README.md and docs/INTERFACE.md, and the README's install links, must
// name that version too, and start npx only through /bin/sh from / (tools/doc-entries.mjs). The one
// other line is `npx -y chopmark demo`, exactly, which a person types.
//
// It reads files only. docs/RELEASING.md says when to change these files.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wrongEntries } from './doc-entries.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const json = (path) => JSON.parse(read(path));

const cargo = read('Cargo.toml');
const version = /^version = "([^"]+)"$/m.exec(cargo.split(/^\[/m).find((part) => part.startsWith('package]')) ?? '')?.[1];
if (!version) {
  console.error('tools/listing-versions.mjs: no version in the [package] section of Cargo.toml.');
  process.exit(1);
}

const server = json('server.json');
const gemini = json('gemini-extension.json');
// The version npx is asked for: an argument of its own, or inside the command line a shell is given.
// Two different ones in one manifest are both shown, and so are wrong.
const pin = (args) => {
  const named = new Set(args.flatMap((a) => [...a.matchAll(/(?<![\w/@.-])chopmark@([^\s"';&|]+)/g)].map((m) => m[1])));
  return named.size > 0 ? [...named].join(' and ') : undefined;
};
const found = [
  ['server.json, version', server.version],
  ['server.json, packages[0].version', server.packages?.[0]?.version],
  ['gemini-extension.json, version', gemini.version],
  ['gemini-extension.json, the npx argument', pin(gemini.mcpServers?.chopmark?.args ?? [])],
  ['plugins/claude/.claude-plugin/plugin.json, version', json('plugins/claude/.claude-plugin/plugin.json').version],
  ['plugins/claude/.mcp.json, the npx argument', pin(json('plugins/claude/.mcp.json').mcpServers?.chopmark?.args ?? [])],
  ['plugins/cursor/.cursor-plugin/plugin.json, version', json('plugins/cursor/.cursor-plugin/plugin.json').version],
  ['plugins/cursor/mcp.json, the npx argument', pin(json('plugins/cursor/mcp.json').mcpServers?.chopmark?.args ?? [])],
];

const wrong = found.filter(([, v]) => v !== version).map(([where, v]) => `${where} is ${JSON.stringify(v)}`);
for (const path of ['README.md', 'docs/INTERFACE.md']) wrong.push(...wrongEntries(read(path), version).map((w) => `${path}, ${w}`));
const mcpName = json('npm/chopmark/package.json').mcpName;
if (mcpName !== server.name) wrong.push(`npm/chopmark/package.json, mcpName is ${JSON.stringify(mcpName)}, and server.json names ${JSON.stringify(server.name)}`);

// The lock beside the Claude plugin: what `npx -y chopmark@<version>` installs, by integrity.
const lockNotes = [];
{
  const wanted = json('plugins/claude/package.json').dependencies?.chopmark;
  const packages = json('plugins/claude/package-lock.json').packages ?? {};
  const locked = packages['node_modules/chopmark'];
  const at = 'plugins/claude/package-lock.json';
  if (!locked) wrong.push(`${at} does not lock the package chopmark`);
  else {
    if (locked.version !== wanted) wrong.push(`${at} locks chopmark ${JSON.stringify(locked.version)}, and plugins/claude/package.json asks for ${JSON.stringify(wanted)}`);
    for (const [name, range] of Object.entries(locked.optionalDependencies ?? {})) {
      const one = packages[`node_modules/${name}`];
      if (range !== locked.version) wrong.push(`${at}: chopmark ${locked.version} asks for ${name} ${JSON.stringify(range)}, not exactly its own version`);
      if (!one) wrong.push(`${at} does not lock ${name}`);
      else if (one.version !== locked.version) wrong.push(`${at} locks ${name} ${JSON.stringify(one.version)}, and chopmark ${JSON.stringify(locked.version)}`);
      else if (!one.integrity) wrong.push(`${at} locks ${name} without an integrity value`);
    }
    if (!locked.integrity) wrong.push(`${at} locks chopmark without an integrity value`);
    const others = Object.keys(packages).filter((k) => k !== '' && k !== 'node_modules/chopmark' && !(k.slice('node_modules/'.length) in (locked.optionalDependencies ?? {})));
    if (others.length > 0) wrong.push(`${at} locks packages chopmark does not ask for: ${others.join(', ')}`);
    if (locked.version === wanted && wanted !== version) lockNotes.push(`${at} still locks chopmark ${wanted}. Once ${version} is public on npm, lock it (docs/RELEASING.md, "After the npm packages are approved").`);
  }
}

if (wrong.length > 0) {
  console.error(`tools/listing-versions.mjs: Cargo.toml says ${version}, but:\n  ${wrong.join('\n  ')}`);
  process.exit(1);
}
console.log(`The listing files and the documents' client entries name ${version}, and mcpName is ${mcpName}.`);
for (const note of lockNotes) console.log(`Note: ${note}`);
if (lockNotes.length === 0) console.log(`plugins/claude/package-lock.json locks chopmark ${version} and its platform packages.`);
