// Assembles Chopmark's npm packages from built binaries and packs them with npm.
// The release workflow and tools/npm-test.mjs both use it.
//
//   node tools/npm-pack.mjs <out-dir> <platform>=<binary> ...
//
// <platform> is darwin-arm64, darwin-x64, linux-x64 or linux-arm64. It writes the
// launcher (chopmark, from npm/chopmark) and one package per platform given into
// <out-dir>/packages/, and their tarballs into <out-dir>. Every package takes its
// version from Cargo.toml. No package has install scripts, and each tarball must
// hold exactly the files listed here, or the script stops.

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLATFORMS = {
  'darwin-arm64': { os: 'darwin', cpu: 'arm64', label: 'macOS on arm64' },
  'darwin-x64': { os: 'darwin', cpu: 'x64', label: 'macOS on x64' },
  'linux-x64': { os: 'linux', cpu: 'x64', libc: 'glibc', label: 'Linux (glibc 2.28 or later) on x64' },
  'linux-arm64': { os: 'linux', cpu: 'arm64', libc: 'glibc', label: 'Linux (glibc 2.28 or later) on arm64' },
};

function stop(message) {
  console.error(`tools/npm-pack.mjs: ${message}`);
  process.exit(1);
}

const [outArg, ...pairs] = process.argv.slice(2);
if (!outArg || pairs.length === 0) stop('usage: node tools/npm-pack.mjs <out-dir> <platform>=<binary> ...');
const out = resolve(outArg);
if (existsSync(out) && readdirSync(out).length > 0) stop(`${out} is not empty.`);

const cargo = readFileSync(join(ROOT, 'Cargo.toml'), 'utf8');
const version = /^version = "([^"]+)"$/m.exec(cargo.split(/^\[/m).find((part) => part.startsWith('package]')) ?? '')?.[1];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) stop('no version in the [package] section of Cargo.toml.');

const source = JSON.parse(readFileSync(join(ROOT, 'npm', 'chopmark', 'package.json'), 'utf8'));
for (const field of ['version', 'optionalDependencies', 'dependencies', 'scripts']) {
  if (field in source) stop(`npm/chopmark/package.json must not set "${field}"; this script writes the version and the platform packages.`);
}

/** Packs one package directory and checks that the tarball holds exactly `expected`. */
function pack(dir, expected) {
  const result = spawnSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', out], { cwd: dir, encoding: 'utf8' });
  if (result.status !== 0) stop(`npm pack failed in ${dir}:\n${result.stderr}`);
  const [info] = JSON.parse(result.stdout);
  const files = info.files.map((f) => f.path).sort();
  if (JSON.stringify(files) !== JSON.stringify([...expected].sort())) stop(`${info.filename} holds ${files.join(', ')}; expected ${expected.join(', ')}.`);
  console.log(`${info.filename}  ${info.integrity}`);
}

const shared = { license: source.license, homepage: source.homepage, repository: source.repository };
const packages = join(out, 'packages');

// The launcher. It lists all four platform packages, whichever binaries were given.
const launcher = join(packages, 'chopmark');
mkdirSync(launcher, { recursive: true });
cpSync(join(ROOT, 'npm', 'chopmark'), launcher, { recursive: true });
copyFileSync(join(ROOT, 'LICENSE'), join(launcher, 'LICENSE'));
const optionalDependencies = Object.fromEntries(Object.keys(PLATFORMS).map((p) => [`@chopmark/${p}`, version]));
writeFileSync(join(launcher, 'package.json'), `${JSON.stringify({ name: source.name, version, ...source, optionalDependencies }, null, 2)}\n`);

const platformDirs = [];
for (const pair of pairs) {
  const [platform, binary] = pair.split('=');
  const target = PLATFORMS[platform];
  if (!target || !binary) stop(`"${pair}" is not <platform>=<binary> with a platform among ${Object.keys(PLATFORMS).join(', ')}.`);
  if (!existsSync(binary)) stop(`no binary at ${binary}.`);
  const name = `@chopmark/${platform}`;
  const dir = join(packages, platform);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  copyFileSync(binary, join(dir, 'bin', 'chopmark'));
  chmodSync(join(dir, 'bin', 'chopmark'), 0o755);
  copyFileSync(join(ROOT, 'LICENSE'), join(dir, 'LICENSE'));
  writeFileSync(join(dir, 'README.md'), `# ${name}\n\nThe Chopmark program for ${target.label}. Install the \`chopmark\` package instead; it uses this one.\n`);
  const manifest = {
    name,
    version,
    description: `The Chopmark program for ${target.label}.`,
    ...shared,
    os: [target.os],
    cpu: [target.cpu],
    ...(target.libc ? { libc: [target.libc] } : {}),
    files: ['bin/chopmark'],
    publishConfig: { access: 'public' },
  };
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  platformDirs.push(dir);
}

pack(launcher, ['LICENSE', 'README.md', 'bin/chopmark.js', 'package.json']);
for (const dir of platformDirs) pack(dir, ['LICENSE', 'README.md', 'bin/chopmark', 'package.json']);
