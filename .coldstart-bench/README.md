# zero-cache cold-start benchmarks

Scripts backing [`../zero-cache-coldstart-report.md`](../zero-cache-coldstart-report.md).
They quantify the dominant cold-start cost (per-process JS module loading down the
fork chain) and the single-process win.

Build the bundle first (all scripts read `packages/zero/out`):

```bash
pnpm install && pnpm --filter @rocicorp/zero build
```

| Script | What it measures | Needs |
|---|---|---|
| `zc-graph.mjs` | Static transitive module subgraph (count + bytes) per worker entry | build |
| `zc-ab.mjs` | Module-load: multi-process serial fork-chain vs single-process (the 74% result) | build |
| `zc-time.mjs` | Per-entry cold vs warm (`NODE_COMPILE_CACHE`) `import()` time | build |
| `smoke.mjs` | Real built bin vs live Postgres: spawn→ready + clean-exit, multi vs `--single-process` | build + Postgres |

```bash
node .coldstart-bench/zc-graph.mjs
node .coldstart-bench/zc-ab.mjs
node .coldstart-bench/zc-time.mjs   # heavier; spawns many node processes
```

Isolation trick: the scripts set `SINGLE_PROCESS=1` so each worker entry's
top-level `if (!singleProcessMode()) runWorker(...)` guard is false — `import()`
then measures pure module load with no DB and no worker run.

## smoke.mjs (real-process end-to-end)

Start a Postgres matching the test config, create the three databases, then run:

```bash
docker run -d --name zc-smoke-pg -e POSTGRES_PASSWORD=pass -e POSTGRES_USER=user \
  -p 54329:5432 postgres:16-alpine \
  postgres -c wal_level=logical -c max_replication_slots=100 -c max_wal_senders=100
for db in zupstream zcvr zchange; do
  docker exec zc-smoke-pg psql -U user -d postgres -c "CREATE DATABASE $db;"
done

node .coldstart-bench/smoke.mjs        # prints spawn->ready + exit code per mode
docker rm -f zc-smoke-pg
```

Observed on one dev machine (fresh-replica cold start), for reference:

```
multi-process            ready=1989ms  exit=code:0   (5 descendant node procs)
single-process (flag)    ready= 647ms  exit=code:0   (0 descendant node procs)
single-process (env)     ready= 665ms  exit=code:0
```
