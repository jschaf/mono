import {consoleLogSink, LogContext} from '@rocicorp/logger';
import '../../../../shared/src/dotenv.ts';

import {exitAfter} from '../../services/life-cycle.ts';
import {
  parentWorker,
  setSingleProcessMode,
  singleProcessMode,
} from '../../types/processes.ts';
import {runWorker} from './run-worker.ts';

/**
 * Whether the user explicitly requested a single-process launch from the
 * command line, via `--single-process` or the `ZERO_SINGLE_PROCESS` env var.
 *
 * This is intentionally distinct from the internal `SINGLE_PROCESS` env var
 * (read by {@link singleProcessMode}). `SINGLE_PROCESS` is set by embedded
 * callers — notably integration tests — that import this module and drive
 * {@link runWorker} themselves over an in-process channel; in that case the
 * module top-level must {bold not} start a worker. When `--single-process` is
 * requested we are instead the real top-level process, so we enable
 * single-process mode, start the stack, and own the process exit.
 *
 * Single-process mode runs the entire zero-cache (dispatcher, change-streamer,
 * replicator, view-syncers, ...) in this one Node process instead of a chain of
 * forked workers. This avoids the per-process module-loading cost that
 * dominates cold start, at the cost of running all view-syncers on a single
 * event loop (no multi-core parallelism). Intended for local development; not
 * recommended for production.
 */
function singleProcessLaunchRequested(): boolean {
  const env = process.env['ZERO_SINGLE_PROCESS'];
  if (env === '1' || env?.toLowerCase() === 'true') {
    return true;
  }
  return process.argv.some(
    arg => arg === '--single-process' || arg === '--single-process=true',
  );
}

const lc = new LogContext('info', {}, consoleLogSink);

if (singleProcessLaunchRequested()) {
  // Real top-level single-process launch. Enable in-process workers and drive
  // the full stack here. exitAfter() owns the process exit, calling
  // process.exit() once all (in-process) workers have drained — this is
  // necessary because ProcessManager#exitImpl only emits an 'exit' event (and
  // does not call process.exit) when in single-process mode.
  setSingleProcessMode(true);
  void exitAfter(lc, () => runWorker(null, process.env));
} else if (!singleProcessMode()) {
  void exitAfter(lc, () => runWorker(parentWorker, process.env));
}
// else: SINGLE_PROCESS is set but an embedded caller drives runWorker itself.

export default runWorker;
