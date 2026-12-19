// Checks that the files the MCP directories read name the version in Cargo.toml, and that the
// npm launcher's mcpName is the registry name in server.json. CI runs it on every push.
//
//   node tools/listing-versions.mjs
//
// It reads files only. docs/RELEASING.md says when to change these files.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const pin = (args) => args.find((a) => a.startsWith('chopmark@'))?.slice('chopmark@'.length);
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
const mcpName = json('npm/chopmark/package.json').mcpName;
if (mcpName !== server.name) wrong.push(`npm/chopmark/package.json, mcpName is ${JSON.stringify(mcpName)}, and server.json names ${JSON.stringify(server.name)}`);

if (wrong.length > 0) {
  console.error(`tools/listing-versions.mjs: Cargo.toml says ${version}, but:\n  ${wrong.join('\n  ')}`);
  process.exit(1);
}
console.log(`The listing files name ${version}, and mcpName is ${mcpName}.`);
