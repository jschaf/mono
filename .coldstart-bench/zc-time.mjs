// Times cold/warm import() of each worker entry in FRESH node processes.
// SINGLE_PROCESS=1 disables the top-level `if(!singleProcessMode()) runWorker()`
// guard, so importing just loads+compiles+top-level-evals the module graph
// WITHOUT trying to run a worker (no DB needed).
import {execFileSync} from 'node:child_process';
import {rmSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = `${REPO}/packages/zero/out`;
const entries = {
  'cli (runner)': `${OUT}/zero/src/cli.js`,
  'main (dispatcher)': `${OUT}/zero-cache/src/server/main.js`,
  'change-streamer': `${OUT}/zero-cache/src/server/change-streamer.js`,
  reaper: `${OUT}/zero-cache/src/server/reaper.js`,
  replicator: `${OUT}/zero-cache/src/server/replicator.js`,
  syncer: `${OUT}/zero-cache/src/server/syncer.js`,
};

const RUNS = 5;

function timeImport(file, env) {
  const code = `
    const t = performance.now();
    try { await import(${JSON.stringify('file://' + file)}); } catch (e) {}
    process.stdout.write(String(performance.now() - t));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: {...process.env, SINGLE_PROCESS: '1', ...env},
    encoding: 'utf8',
  });
  return parseFloat(out);
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function bench(label, env) {
  console.log(`\n=== ${label} (median of ${RUNS}, fresh process each) ===`);
  console.log('entry'.padEnd(22), 'median ms'.padStart(10), 'min'.padStart(8), 'max'.padStart(8));
  for (const [name, file] of Object.entries(entries)) {
    const samples = [];
    for (let i = 0; i < RUNS; i++) samples.push(timeImport(file, env));
    console.log(
      name.padEnd(22),
      median(samples).toFixed(0).padStart(10),
      Math.min(...samples).toFixed(0).padStart(8),
      Math.max(...samples).toFixed(0).padStart(8),
    );
  }
}

// 1) Cold: no V8 compile cache (each run is a pristine process anyway)
bench('COLD (no NODE_COMPILE_CACHE)', {NODE_COMPILE_CACHE: ''});

// 2) Warm V8 compile cache: prime once, then measure
const cacheDir = mkdtempSync(tmpdir() + '/zc-cache-');
for (const file of Object.values(entries)) timeImport(file, {NODE_COMPILE_CACHE: cacheDir});
bench(`WARM (NODE_COMPILE_CACHE primed at ${cacheDir})`, {NODE_COMPILE_CACHE: cacheDir});
rmSync(cacheDir, {recursive: true, force: true});
