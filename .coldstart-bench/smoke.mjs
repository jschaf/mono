// Real-process smoke test of the --single-process CLI flag.
// Launches the BUILT bin against a live Postgres, measures spawn->ready,
// then SIGTERMs and asserts a clean (code 0) exit.
import {spawn} from 'node:child_process';
import {rmSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = `${REPO}/packages/zero/out/zero/src/cli.js`;
// Requires a Postgres started for the smoke test — see README.md.
const PG = 'postgresql://user:pass@localhost:54329';

function baseEnv(port, replica) {
  return {
    ...process.env,
    ZERO_UPSTREAM_DB: `${PG}/zupstream`,
    ZERO_CVR_DB: `${PG}/zcvr`,
    ZERO_CHANGE_DB: `${PG}/zchange`,
    ZERO_REPLICA_FILE: replica,
    ZERO_PORT: String(port),
    ZERO_NUM_SYNC_WORKERS: '1',
    ZERO_LOG_LEVEL: 'info',
    ZERO_ENABLE_TELEMETRY: 'false',
    ZERO_ENABLE_STARTUP_MESSAGE: '0',
    ZERO_ADMIN_PASSWORD: 'smoke-test-pw',
    // Don't inherit a single-process env that would taint the multi-process run.
    SINGLE_PROCESS: '0',
    ZERO_SINGLE_PROCESS: '0',
  };
}

function waitForReady(child, deadlineMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = fn => v => {
      if (!done) {
        done = true;
        fn(v);
      }
    };
    const ok = finish(resolve);
    const fail = finish(reject);
    const buf = [];
    const scan = d => {
      const s = d.toString();
      buf.push(s);
      // Runner emits this at full readiness in BOTH modes (run-worker.ts).
      const m = s.match(/zero-cache ready \((\d+(?:\.\d+)?) ms\)/);
      if (m) ok({selfReportedMs: parseFloat(m[1])});
    };
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('exit', (code, sig) =>
      fail(new Error(`exited before ready: code=${code} sig=${sig}\n${buf.join('')}`)),
    );
    setTimeout(() => fail(new Error(`timeout before ready\n${buf.join('')}`)), deadlineMs);
  });
}

function shutdownAndWait(child, deadlineMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('did NOT exit within timeout after SIGTERM (hang)')),
      deadlineMs,
    );
    child.on('exit', (code, sig) => {
      clearTimeout(timer);
      resolve({code, sig});
    });
    child.kill('SIGTERM');
  });
}

async function run(label, extraArgs) {
  const port = 7000 + Math.floor((Date.now() % 1000));
  const replica = `/tmp/zc-smoke-${label}-${port}.db`;
  rmSync(replica, {force: true});
  rmSync(replica + '-wal', {force: true});
  rmSync(replica + '-shm', {force: true});

  const t0 = performance.now();
  const child = spawn(process.execPath, [BIN, ...extraArgs], {
    env: baseEnv(port, replica),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const ready = await waitForReady(child, 30_000);
  const spawnToReadyMs = performance.now() - t0;

  // Count how many node processes are alive under this child (1 = single-process).
  const exit = await shutdownAndWait(child, 15_000);
  rmSync(replica, {force: true});

  return {label, spawnToReadyMs, ...ready, exit};
}

const results = [];
// Run multi-process first, then single-process (warm FS for both; fair-ish).
for (const [label, args] of [
  ['multi-process', []],
  ['single-process (flag)', ['--single-process']],
  ['single-process (env)', []], // ZERO_SINGLE_PROCESS handled below
]) {
  let r;
  if (label === 'single-process (env)') {
    // exercise the env path
    const port = 7100 + Math.floor((Date.now() % 800));
    const replica = `/tmp/zc-smoke-env-${port}.db`;
    rmSync(replica, {force: true});
    const t0 = performance.now();
    const child = spawn(process.execPath, [BIN], {
      env: {...baseEnv(port, replica), ZERO_SINGLE_PROCESS: 'true'},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const ready = await waitForReady(child, 30_000);
    const spawnToReadyMs = performance.now() - t0;
    const exit = await shutdownAndWait(child, 15_000);
    rmSync(replica, {force: true});
    r = {label, spawnToReadyMs, ...ready, exit};
  } else {
    r = await run(label, args);
  }
  results.push(r);
  console.log(
    `${label.padEnd(24)} ready=${r.spawnToReadyMs.toFixed(0).padStart(5)}ms ` +
      `self=${String(r.selfReportedMs).padStart(6)}ms exit=code:${r.exit.code} sig:${r.exit.sig}`,
  );
}

const allCleanExit = results.every(r => r.exit.code === 0);
console.log('\nAll processes exited cleanly (code 0) on SIGTERM:', allCleanExit);
process.exit(allCleanExit ? 0 : 1);
