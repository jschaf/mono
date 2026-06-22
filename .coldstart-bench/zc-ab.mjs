// A/B: module-load cost, multi-process fork-chain (serial) vs single-process.
// SINGLE_PROCESS=1 disables the run-worker top-level guard, so importing an
// entry just loads its module graph (no DB, no worker run).
import {execFileSync} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = `${REPO}/packages/zero/out`;
// The serialized fork chain for a 1-syncer dev start:
const CHAIN = [
  ['runner', `${OUT}/zero/src/cli.js`],
  ['dispatcher', `${OUT}/zero-cache/src/server/main.js`],
  ['change-streamer', `${OUT}/zero-cache/src/server/change-streamer.js`],
  ['reaper', `${OUT}/zero-cache/src/server/reaper.js`],
  ['replicator', `${OUT}/zero-cache/src/server/replicator.js`],
  ['syncer', `${OUT}/zero-cache/src/server/syncer.js`],
];
const RUNS = 3;
const env = {...process.env, SINGLE_PROCESS: '1', NODE_COMPILE_CACHE: ''};

// (A) Each entry in its OWN fresh process; the fork chain serializes these,
// so the module-load contribution to cold start ~= the SUM of these.
function multiProcessSerial() {
  let total = 0;
  const per = {};
  for (const [name, file] of CHAIN) {
    const code = `const t=performance.now();try{await import(${JSON.stringify('file://' + file)})}catch(e){};process.stdout.write(String(performance.now()-t))`;
    const ms = parseFloat(
      execFileSync(process.execPath, ['--input-type=module', '-e', code], {env, encoding: 'utf8'}),
    );
    per[name] = ms;
    total += ms;
  }
  return {total, per};
}

// (B) ONE fresh process imports the whole chain sequentially. Shared modules
// load once (ESM registry dedup) — this is the single-process module-load cost.
function singleProcess() {
  const imports = CHAIN.map(
    ([, f]) => `await import(${JSON.stringify('file://' + f)});`,
  ).join('\n');
  const code = `const t=performance.now();try{\n${imports}\n}catch(e){console.error(e)};process.stdout.write(String(performance.now()-t))`;
  return parseFloat(
    execFileSync(process.execPath, ['--input-type=module', '-e', code], {env, encoding: 'utf8'}),
  );
}

const med = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

const aSamples = [];
const aPer = {};
for (let i = 0; i < RUNS; i++) {
  const r = multiProcessSerial();
  aSamples.push(r.total);
  for (const k in r.per) (aPer[k] ??= []).push(r.per[k]);
}
const bSamples = [];
for (let i = 0; i < RUNS; i++) bSamples.push(singleProcess());

console.log('Per-entry module-load (median ms), separate fresh processes:');
for (const k in aPer) console.log('  ', k.padEnd(18), med(aPer[k]).toFixed(0));
console.log('');
console.log('(A) MULTI-PROCESS serial sum (module-load only):', med(aSamples).toFixed(0), 'ms');
console.log('(B) SINGLE-PROCESS one process, chain imported  :', med(bSamples).toFixed(0), 'ms');
console.log('Module-load reduction (A->B):', (100 * (1 - med(bSamples) / med(aSamples))).toFixed(0) + '%');
