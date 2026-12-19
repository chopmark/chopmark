// Case REF-6 of the refactor's proof (plan section 8.1): what the release is built from.
//
//   - `cargo tree -e normal --locked` with default features, for this platform and for
//     every platform (`--target all`): must be identical.
//   - Cargo.lock's bytes: must be identical (a feature is not written in it, so R4's
//     serde_json "raw_value" adds nothing there).
//   - every crate and feature enabled (`cargo tree -e normal,features --prefix none`, as a set):
//     identical except serde_json's "raw_value" feature, which plan step R4 adds on purpose;
//     any other feature that changes shows.
//   - tools/audit.sh, only with --audit (it installs cargo-audit into .tools/ the first time,
//     which takes minutes, and fetches the advisory database).
//
// Nothing is built and nothing is fetched: cargo runs with --offline.
//
//   node tools/capture-deps.mjs --source <dir with Cargo.toml> --out <file.json> [--audit]
//   node tools/capture-deps.mjs --manifest-from <dir> --out <file.json>
//       (B0's baseline: copies Cargo.toml and Cargo.lock from <dir> into a temporary folder
//        with an empty main.rs, so the source folder is only read)

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function cargo(source, args) {
  const r = spawnSync('cargo', [...args, '--locked', '--offline', '--manifest-path', join(source, 'Cargo.toml')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return `cargo ${args.join(' ')} failed (exit ${r.status}):\n${r.stderr}`;
  // The package's own line names the folder it was read from.
  return r.stdout.replace(/^(chopmark v\S+) \([^)]*\)/gm, '$1 (<source>)');
}

export function captureDeps({ source, audit = false }) {
  const out = {
    case: 'deps',
    tree: cargo(source, ['tree', '-e', 'normal']),
    treeAllTargets: cargo(source, ['tree', '-e', 'normal', '--target', 'all']),
    // Every crate and every feature enabled, once each, sorted: the shape of the printed tree
    // changes when a feature is added, so the set is compared.
    features: [...new Set(cargo(source, ['tree', '-e', 'normal,features', '--prefix', 'none']).split('\n').map((l) => l.replace(/ \(\*\)$/, '')).filter(Boolean))].sort().join('\n'),
    cargoLockSha256: createHash('sha256').update(readFileSync(join(source, 'Cargo.lock'))).digest('hex'),
    audit: null,
  };
  if (audit) {
    const r = spawnSync('sh', [join(source, 'tools', 'audit.sh')], { cwd: source, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    out.audit = { exit: r.status, output: r.stdout + r.stderr };
  }
  return out;
}

/** The features tree with serde_json's "raw_value" taken out (plan step R4 adds it on purpose). */
export function featuresWithoutRawValue(text) {
  return text
    .split('\n')
    .filter((l) => !/serde_json feature "raw_value"/.test(l))
    .join('\n');
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = arg('--out');
  const from = arg('--manifest-from');
  let source = arg('--source');
  let temporary = null;
  if (from) {
    temporary = mkdtempSync(join(tmpdir(), 'chopmark-deps-'));
    copyFileSync(join(from, 'Cargo.toml'), join(temporary, 'Cargo.toml'));
    copyFileSync(join(from, 'Cargo.lock'), join(temporary, 'Cargo.lock'));
    mkdirSync(join(temporary, 'src'));
    writeFileSync(join(temporary, 'src', 'main.rs'), 'fn main() {}\n');
    source = temporary;
  }
  if (!source || !out) {
    console.error('usage: node tools/capture-deps.mjs --source <dir> --out <file.json> [--audit] | --manifest-from <dir> --out <file.json>');
    process.exit(2);
  }
  try {
    writeFileSync(out, JSON.stringify(captureDeps({ source, audit: process.argv.includes('--audit') }), null, 2) + '\n');
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
  console.error(`Wrote ${out}.`);
}
