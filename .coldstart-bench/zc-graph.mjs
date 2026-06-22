// Static transitive import-graph analyzer over the built `out` dir.
// Counts modules + bytes reachable from each worker entry (preserveModules output).
import {readFileSync, statSync, existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = `${REPO}/packages/zero/out`;

// crude but effective: match static import/export-from specifiers
const SPEC_RE =
  /(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g;
const BARE_IMPORT_RE = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
const DYN_IMPORT_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

function resolveSpec(fromFile, spec) {
  if (!spec.startsWith('.') && !spec.startsWith('/')) return null; // external/bare
  let p = resolve(dirname(fromFile), spec);
  if (existsSync(p) && statSync(p).isFile()) return p;
  for (const ext of ['.js', '.mjs']) {
    if (existsSync(p + ext)) return p + ext;
  }
  if (existsSync(p) && statSync(p).isDirectory()) {
    for (const idx of ['index.js', 'index.mjs']) {
      if (existsSync(resolve(p, idx))) return resolve(p, idx);
    }
  }
  return null;
}

function walk(entry, {includeDynamic} = {includeDynamic: false}) {
  const seen = new Set();
  const stack = [entry];
  let missing = 0;
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    let src;
    try {
      src = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const specs = new Set();
    let m;
    SPEC_RE.lastIndex = 0;
    while ((m = SPEC_RE.exec(src))) specs.add(m[1]);
    BARE_IMPORT_RE.lastIndex = 0;
    while ((m = BARE_IMPORT_RE.exec(src))) specs.add(m[1]);
    if (includeDynamic) {
      DYN_IMPORT_RE.lastIndex = 0;
      while ((m = DYN_IMPORT_RE.exec(src))) specs.add(m[1]);
    }
    for (const spec of specs) {
      const r = resolveSpec(f, spec);
      if (r) stack.push(r);
      else if (spec.startsWith('.')) missing++;
    }
  }
  let bytes = 0;
  for (const f of seen) {
    try {
      bytes += statSync(f).size;
    } catch {}
  }
  return {count: seen.size, bytes, missing, files: seen};
}

const entries = {
  'cli (runner)': `${OUT}/zero/src/cli.js`,
  'main (dispatcher)': `${OUT}/zero-cache/src/server/main.js`,
  'change-streamer': `${OUT}/zero-cache/src/server/change-streamer.js`,
  reaper: `${OUT}/zero-cache/src/server/reaper.js`,
  replicator: `${OUT}/zero-cache/src/server/replicator.js`,
  syncer: `${OUT}/zero-cache/src/server/syncer.js`,
  mutator: `${OUT}/zero-cache/src/server/mutator.js`,
  'shadow-syncer': `${OUT}/zero-cache/src/server/shadow-syncer.js`,
};

console.log(
  'entry'.padEnd(22),
  'modules'.padStart(8),
  'KB(static)'.padStart(11),
  'dynModules'.padStart(11),
);
const graphs = {};
for (const [name, file] of Object.entries(entries)) {
  if (!existsSync(file)) {
    console.log(name.padEnd(22), 'MISSING');
    continue;
  }
  const stat = walk(file, {includeDynamic: false});
  const dyn = walk(file, {includeDynamic: true});
  graphs[name] = stat;
  console.log(
    name.padEnd(22),
    String(stat.count).padStart(8),
    (stat.bytes / 1024).toFixed(0).padStart(11),
    String(dyn.count).padStart(11),
  );
}

// Union of all worker subgraphs vs total — how much overlap / how much is shared
const union = new Set();
for (const g of Object.values(graphs)) for (const f of g.files) union.add(f);
console.log('\nUnion of all worker static subgraphs:', union.size, 'modules');
