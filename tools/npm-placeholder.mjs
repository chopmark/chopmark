// Writes four placeholder packages, one per platform package name, for the owner
// to stage once from his own machine. Staging a package that does not exist yet
// creates it on npmjs.com (with a public version 0.0.0-stage), and npm lets a
// trusted publisher be set only on a package that exists. Each placeholder holds a
// package.json and a README, and never a binary. docs/RELEASING.md says what to run.
//
//   node tools/npm-placeholder.mjs <out-dir>

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? '');
if (!process.argv[2]) {
  console.error('usage: node tools/npm-placeholder.mjs <out-dir>');
  process.exit(1);
}
if (existsSync(out) && readdirSync(out).length > 0) {
  console.error(`tools/npm-placeholder.mjs: ${out} is not empty.`);
  process.exit(1);
}

const source = JSON.parse(readFileSync(join(ROOT, 'npm', 'chopmark', 'package.json'), 'utf8'));
for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) {
  const name = `@chopmark/${platform}`;
  const dir = join(out, platform);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    name,
    version: '0.0.0-placeholder',
    description: 'A placeholder. The Chopmark program for this platform comes with the first release; install chopmark.',
    license: source.license,
    homepage: source.homepage,
    repository: source.repository,
    files: ['README.md'],
  };
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(dir, 'README.md'), `# ${name}\n\nA placeholder that holds no program. Install \`chopmark\` instead.\n`);
  console.log(dir);
}
