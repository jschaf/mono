# zero-cache cold-start optimization report

Source: `rocicorp/mono` @ `fe0330fcd` (`packages/zero-cache/src/...`). All numbers
below were measured in this checkout (Node v24.6.0) against the built bundle
(`packages/zero/out`, `pnpm --filter @rocicorp/zero build`).

## TL;DR

The dominant cold-start cost is **per-process JavaScript module loading, serialized
down a fork chain**. This is confirmed both structurally (code) and empirically
(measurement). The single highest-leverage change is a **supported single-process
launch mode**, which the codebase already implements and tests — it is just not
reachable from the CLI.

Measured, in this checkout:

| Quantity | Value |
|---|---|
| Built `.js` files in `out/` | **549** (~2.0 MB), `preserveModules: true` |
| Modules pulled by the heaviest worker entry (`syncer`) | **220** (~899 KB of zero's own code, externals on top) |
| Union of all worker subgraphs (zero's own modules) | **300** |
| Sum of subgraphs across a 1-syncer fork chain | **662** module-instances across 6 processes |
| **Multi-process serial module-load** (1-syncer chain) | **944 ms** |
| **Single-process module-load** (same modules, one process) | **248 ms** |
| **Reduction** | **74 %** |
| NODE_COMPILE_CACHE warm vs cold (heaviest entry) | **9 %** only |

The 74 % figure is the transferable result: single-process removes the redundant
re-loading of the shared module graph and of every external dep (postgres, ws,
fastify, otel, the sqlite native addon) across 6 processes, and removes the serial
fork barriers.

**This was then prototyped and validated end-to-end** (see §"Prototype & validation"
below). A `--single-process` CLI flag was added and measured against a live
Postgres on a fresh-replica cold start (the `--reset-db` scenario):

| Mode | spawn→ready | self-reported ready | descendant procs | exit on SIGTERM |
|---|---|---|---|---|
| multi-process (default) | **1989 ms** | 1793 ms | 5 | code 0 |
| single-process (`--single-process`) | **647 ms** | 523 ms | **0** | code 0 |
| single-process (`ZERO_SINGLE_PROCESS`) | 665 ms | 540 ms | 0 | code 0 |

**~67 % faster spawn→ready (~71 % on the self-reported number)**, the whole stack
in one process, clean shutdown. Applied to the downstream ~2957 ms baseline, that
ratio implies **~0.9–1.0 s** cold start.

---

## How startup actually works (verified)

CLI bin `zero-cache` → `packages/zero/out/zero/src/cli.js` → imports
`zero-cache/src/server/runner/main.ts`.

The process tree is a **fork chain with serial barriers**, not a fan-out:

```
runner  (server/runner/main.ts → run-worker.ts)   loads bundle, serves :PORT
  └─fork→ dispatcher (server/main.ts)              loads bundle
            ├─fork→ change-streamer   await ready   ← initial sync, opens replica
            ├─fork→ reaper            await ready   ← CVR migrations
            ├─fork→ replicator        await ready   ← opens serving replica
            └─fork→ syncer × N        await all ready
```

Each `fork()` (`types/processes.ts:childWorker`) spawns a fresh Node process that
**independently** resolves+reads+parses+compiles+top-level-evals its slice of the
~2 MB bundle plus all external deps. `server/main.ts` `await`s each worker's `ready`
message before forking the next (`change-streamer` lines 116-147, `reaper`
150-155, `replicator` 170-180), so the module loads largely **serialize**. This
matches the downstream timeline (~1160 ms of silence before the first DB
transaction = runner-load → dispatcher-load → change-streamer-load).

`numSyncWorkers` defaults to `max(1, availableParallelism() - 1)`
(`config/normalize.ts:87`) — so on a developer's multi-core laptop the chain forks
**many** syncers (the heaviest 220-module entry), not 3.

---

## Ranked recommendations

### 1. Supported single-process launch mode  — IMPACT: HIGH · EFFORT: LOW · CHANGES PROCESS MODEL (dev-only) · ✅ PROTOTYPED & VALIDATED

**What exists.** Single-process mode is fully implemented and exercised:
- `types/processes.ts`: `singleProcessMode()` (env `SINGLE_PROCESS != "0"` or
  `setSingleProcessMode(true)`); `childWorker()` runs workers via in-process
  `import()` + `inProcChannel` (EventEmitter) instead of `fork()`.
- Every worker entry guards its top-level run with `if (!singleProcessMode())` and
  exports `default runWorker`, so in-proc `import()` loads the module without
  double-running it.
- `server/debug/single.ts` is the programmatic driver:
  `setSingleProcessMode(true); await runWorker(null, process.env)`.
- `integration/integration.pg.test.ts:482` runs the **entire** stack
  (runner→dispatcher→change-streamer→reaper→replicator→syncer) in one process via
  `childWorker(runner/main.ts)` with `SINGLE_PROCESS=1`, validating sync of pg
  **and** custom upstreams, query hydration, and **graceful shutdown** (asserts
  exit code 0, line 502). `life-cycle.test.ts` and `change-streamer.pg.test.ts`
  also use it.

**Why it's not reachable from the CLI.** `server/runner/main.ts:8` and
`server/main.ts:224` both do `if (!singleProcessMode()) runWorker(...)`. With
`SINGLE_PROCESS=1` the bin's top-level guard is false and nothing invokes
`runWorker`, so the process loads and exits (verified). The single-process path is
designed for an embedded/test caller that drives `runWorker` with an in-proc
parent.

**The change.** Promote `debug/single.ts` to a supported entry behind a flag:
add `--single-process` (or honor `SINGLE_PROCESS=1`) in `cli.ts`/`runner/main.ts`;
when set, call `setSingleProcessMode(true)` and
`exitAfter(lc, () => runWorker(null, process.env))`. ~10 lines.

**Measured impact.** Module-load 944 ms → 248 ms (**74 %**) for a 1-syncer chain;
plus 5 fewer process spawns and no serial fork barriers; external deps loaded once
instead of 6×. Conservatively halves the downstream ~3 s cold start.

**Adversarial correctness review (done):**
- **Custom mutators / custom queries — PRESERVED.** They are HTTP egress *from the
  syncer worker* to the app's `push`/`mutate.url` and `get-queries` URL
  (`workers/syncer.ts:125-136` `pushConfig`/`customQueryConfig`; `custom/fetch.ts`,
  `custom-queries/transform-query.ts`). No separate zero-cache process is involved.
  The only mutator *process* (`MUTATOR_URL`) is gated behind
  `clientConnectionBifurcated = false` (`server/main.ts:41`) — never spawned in any
  mode. Single-process does not touch this path.
- **WebSocket handoff — WORKS.** `installWebSocketHandoff` passes the real
  `net.Socket` via `sender.send(data, socket)`; in-proc that's
  `EventEmitter.emit('message', msg, socket)` — the socket is passed by reference
  in the same process, so `handleUpgrade` succeeds (`types/websocket-handoff.ts`).
- **View-syncer concurrency — LOST (acceptable for dev).** N syncers collapse to
  one event loop. CPU-bound ZQL/IVM no longer parallelizes across cores. Fine for a
  1-developer dev box (`ZERO_NUM_SYNC_WORKERS=1`); **must not** be a production
  default. Gate the flag/docs as dev-only.
- **change-streamer HTTP server — unchanged.** It always binds its port
  (`change-streamer.ts:226`) in both modes; not a single-process regression.
- **write-worker — unchanged.** Spawned via `node:worker_threads`
  (`replicator/write-worker-client.ts:1`), independent of fork/single-process.
- **Graceful shutdown — one real gotcha to fix.** `ProcessManager.#exitImpl`
  (`life-cycle.ts:95-100`) does `proc.emit('exit', code)` instead of
  `process.exit(code)` when `singleProcessMode()` (comment: "For unit / integration
  tests"). `process.emit('exit')` runs listeners but does **not** terminate the
  process. The embedded/test case is fine (the test harness owns the lifecycle and
  asserts exit 0). A **real** CLI single-process process must not rely on this — it
  must wrap in `exitAfter()` (as all other entries do) so `processes.done()`
  resolving → `runWorker` returning → `process.exit(0)` actually terminates after a
  clean drain. Side effect: exit code collapses to 0/-1 (loses
  `INTENTIONAL_SHUTDOWN_ERROR_CODE` fidelity) — irrelevant for dev. **`debug/single.ts`
  as-is omits `exitAfter` and could hang on shutdown if any handle stays open;
  the supported entry must add it.**

---

## Prototype & validation (lever #1)

Branch `zero-cache-single-process-cli`. Diff: **2 files**, no public-API removal.

1. `config/zero-config.ts` — registered a `singleProcess` boolean option
   (`--single-process` / `ZERO_SINGLE_PROCESS`). Required so the flag parses both
   on the CLI and in the argv forwarded to in-proc workers (`childWorker` appends
   `process.argv.slice(2)`).
2. `server/runner/main.ts` — added the real top-level single-process launch:

   ```ts
   if (singleProcessLaunchRequested()) {        // --single-process / ZERO_SINGLE_PROCESS
     setSingleProcessMode(true);                // childWorker → in-proc, guards off
     void exitAfter(lc, () => runWorker(null, process.env));  // owns real process.exit
   } else if (!singleProcessMode()) {
     void exitAfter(lc, () => runWorker(parentWorker, process.env));  // unchanged
   }
   // else: SINGLE_PROCESS set but an embedded caller (tests) drives runWorker
   ```

   `singleProcessLaunchRequested()` reads the CLI flag/env directly — kept **distinct
   from** the internal `SINGLE_PROCESS` var so the embedded integration-test path
   (which sets `SINGLE_PROCESS=1` and drives `runWorker` itself) is untouched.
   `exitAfter` is essential: `ProcessManager.#exitImpl` only *emits* `'exit'` (no
   `process.exit`) in single-process mode, so without the wrapper a real top-level
   process would not terminate. The wrapper's `process.exit()` is forceful, making
   shutdown deterministic regardless of lingering handles.

**Validation performed (all green):**

- `pnpm exec vitest --project='*16*' run src/integration/integration.pg.test.ts`
  → **9/9 pass** (embedded single-process: pg + custom upstream sync, query
  hydration, graceful shutdown) — confirms the change doesn't regress the existing
  single-process path.
- `pnpm exec vitest --project='*no-pg*' run life-cycle.test.ts worker-dispatcher.test.ts`
  → **44/44 pass**.
- `lint` 0 errors on the two changed files; `check-types` clean; `format` clean.
- **Real built bin** (`.coldstart-bench/smoke.mjs`) against a live Postgres
  (fresh-replica cold start): multi-process 1989 ms → single-process 647 ms
  (**−67 %**), via both `--single-process` and `ZERO_SINGLE_PROCESS`, **exit code 0**
  on SIGTERM in every case.
- **Process-count probe**: multi-process spawns 5 descendant node processes;
  single-process spawns **0** — the whole stack runs in one process.

**Remaining work before merge:** (a) gate as dev-only in docs and refuse/ignore in
multi-node configs (`changeStreamerMode !== 'dedicated'`); (b) note that the
single-process exit code collapses to 0/-1 (loses
`INTENTIONAL_SHUTDOWN_ERROR_CODE` fidelity — irrelevant for dev); (c) add a no-pg
unit test for `singleProcessLaunchRequested()` parsing; (d) consider wiring
`--single-process` into `zero-cache-dev` so `bun run dev` picks it up.

---

### 2. `--lazy-startup` (ALREADY EXISTS) — IMPACT: MEDIUM (dev) · EFFORT: ZERO · NO CODE CHANGE

`lazyStartup` config (`zero-config.ts:1052`, default false, "only supported in
single-node mode"). When set, the runner does **not** eagerly `startZeroCache()`
(`run-worker.ts:82`); it serves `:PORT` immediately and forks the dispatcher chain
on the **first** websocket connection (`zero-dispatcher.ts:#handoff`).

Use it to make `bun run dev` reach "process up / port listening" almost instantly
and overlap the ~3 s worker startup with the app's own Vite/boot, so the first
query (not the spawn) pays the cost. **Honest caveat:** it *defers*, not removes —
time-to-first-query is unchanged; it only helps if the harness's "ready" gate is
"port listening" or if app boot hides it. Try `ZERO_LAZY_STARTUP=true` downstream
and re-measure both marks.

---

### 3. Bundle the server worker entries (drop `preserveModules` for them) — IMPACT: MEDIUM-HIGH · EFFORT: MEDIUM · NO PUBLIC API CHANGE

`zero/tool/build.ts:139` sets `preserveModules: true` for the whole build, emitting
one `.js` per source module (549 files). The client-facing exports need that for
downstream tree-shaking, but the **server worker entries are executed directly by
Node and never re-bundled** — for them, preserveModules is pure cold-start tax
(hundreds of `stat`+`read`+link+eval per worker; `syncer` = 220 files).

Change: add a second Rollup output (or a separate `viteBuild`) for the worker
entries (`getWorkerEntryPoints()` + `cli`/`runner/main`) with
`preserveModules: false` and minimal code-splitting, leaving the package `exports`
on preserveModules. Result: each worker loads ~1 file instead of 100s.

**Helps both process models** (and stacks with #1: even single-process loads 300
modules → ~1 bundle). Also makes NODE_COMPILE_CACHE far more effective (one cache
entry per worker). Guard: keep externals external (`assertNoNodeModulesInOut`
already enforces this); verify sourcemaps and that worker `import.meta.url`-based
path logic (`worker-urls.ts`) still resolves post-bundle. Validate with the full
`pnpm --filter zero-cache test` + a built-bin smoke run.

---

### 4. Break the change-streamer↔reaper serialization — IMPACT: LOW-MEDIUM · EFFORT: LOW · PRESERVES PROCESS MODEL

In `server/main.ts` the reaper is forked **after** `await changeStreamerReady`
(lines 116-155), but the reaper (CVR-DB migrations) is **independent** of the
change-streamer (replica/upstream). In the downstream timeline the reaper only
becomes ready at 2355 ms, serially after change-streamer (1530 ms).

Change: fork change-streamer and reaper **concurrently**, then `await` both before
the replicator (which needs the replica) and syncers (which need migrated CVR).
Overlaps the reaper's load+migration with the change-streamer's initial sync.
Guard: the replicator must still wait on change-streamer only; syncers wait on both
reaper and replicator. Low risk; reorders awaits without changing dependencies.
(Most valuable in multi-process; in single-process #1 these run in one loop anyway.)

---

### 5. Defer eager imports in worker entries — IMPACT: LOW · EFFORT: LOW-MEDIUM

`change-streamer.ts:11-12` eagerly imports **both** `initializePostgresChangeSource`
and `initializeCustomChangeSource`; only one is used per `upstream.type`. Similar
candidates: otel (`otel-start.ts`), inspector, litestream command modules. Convert
the unused-branch ones to `await import()` inside the chosen branch.

**Caveat (measured):** top-level eval is *not* the dominant cost here — warm
compile cache (which removes parse/compile) only saved 9 %. The win is reduced
module **count/IO**, so this is a minor, incremental lever. Do it opportunistically;
don't expect more than low-single-digit percent.

---

### 6. NODE_COMPILE_CACHE / ZERO_NUM_SYNC_WORKERS (ALREADY SHIPPED) — keep, but right-size expectations

- `NODE_COMPILE_CACHE`: measured **9 %** on the heaviest entry (caches V8 bytecode
  only; not resolution/IO/instantiation). Keep it; it's free. Stacks better after #3.
- `ZERO_NUM_SYNC_WORKERS=1` for dev: bigger than realized — the default scales with
  cores (`normalize.ts:87`), so on an 8–16-core dev machine the default spawns
  7–15 syncers, each loading the 220-module graph. **1 is the right dev value.**

---

### 7. V8 startup snapshot (`--build-snapshot`) — IMPACT: ? · EFFORT: HIGH · LIKELY NOT WORTH IT

Snapshotting the worker entry graphs could cut parse/instantiation, but: ESM +
top-level `await` + the native addon (`@rocicorp/zero-sqlite3`) + dynamic
`childWorker` import make snapshot building fragile, and Node's snapshot support for
full ESM graphs is still limited. Given compile cache only bought 9 %, the
parse/compile slice that a snapshot targets is small. **Recommend deferring** behind
#1 and #3, which attack the larger IO/coordination slice for far less risk.

---

### Out of scope (assessed briefly)

- **Bun / `bun build --compile` AOT:** blocked — `@rocicorp/zero-sqlite3` is a
  better-sqlite3 fork that Bun refuses to `dlopen` (oven-sh/bun#4290). Off the table
  unless storage moves to a Bun-compatible binding (e.g. `bun:sqlite`). Not
  recommended as a cold-start play.
- **Merging initial-sync and serving replicators:** for a fresh small single-node
  replica the change-streamer does initial sync and the serving replicator opens the
  same file; conceptually unifiable, but high blast radius (multi-node, backup,
  litestream copy modes). Subsumed by #1 (single-process runs them in one process)
  — don't pursue separately.

---

## Reproduce the measurements

Scripts live in `.coldstart-bench/` (this repo):

```bash
pnpm install && pnpm --filter @rocicorp/zero build      # produces packages/zero/out
node .coldstart-bench/zc-graph.mjs  # static module-subgraph per worker entry
node .coldstart-bench/zc-ab.mjs     # multi-process-serial vs single-process module-load (74%)
node .coldstart-bench/zc-time.mjs   # per-entry cold vs warm (NODE_COMPILE_CACHE) timing
```

Isolation trick used throughout: set `SINGLE_PROCESS=1` so the worker entry's
top-level `if (!singleProcessMode()) runWorker(...)` guard is false — `import()`
then measures pure module load with no DB/worker run.

End-to-end validation (needs Docker): `pnpm --filter zero-cache test:pg16` runs the
single-process integration test that covers sync, custom upstream, and graceful
shutdown.
```
```
