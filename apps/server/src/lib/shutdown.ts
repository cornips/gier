import type { EventEmitter } from 'node:events';

/**
 * Stops Gier cleanly on SIGTERM and SIGINT (`docker stop`, `docker compose up` with a new image,
 * Ctrl+C). Node running as PID 1 in a container ignores SIGTERM unless it listens for it, so Docker
 * would kill it after its grace period (exit 137), which container hosts report as an unexpected stop.
 *
 * `stop` gets `deadlineMs` to finish; after that the process exits anyway. A second signal exits at once.
 */
export function exitOnSignals(
  stop: () => Promise<void> | void,
  {
    deadlineMs = 8_000,
    signals = ['SIGTERM', 'SIGINT'],
    proc = process,
    exit = (code: number) => process.exit(code),
    log = (msg: string) => console.log(msg),
  }: {
    deadlineMs?: number;
    signals?: NodeJS.Signals[];
    proc?: EventEmitter;
    exit?: (code: number) => void;
    log?: (msg: string) => void;
  } = {},
): void {
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) {
      log(`${signal} again: exiting now`);
      exit(1);
      return;
    }
    stopping = true;
    log(`${signal} received: shutting down`);
    const timer = setTimeout(() => {
      log(`Shutdown took longer than ${deadlineMs} ms: exiting anyway`);
      exit(1);
    }, deadlineMs);
    void Promise.resolve()
      .then(stop)
      .then(
        () => {
          clearTimeout(timer);
          log('Stopped');
          exit(0);
        },
        (e: unknown) => {
          clearTimeout(timer);
          console.error('Shutdown failed', e);
          exit(1);
        },
      );
  };
  for (const signal of signals) proc.on(signal, onSignal);
}

/** Resolves once `idle()` is true, or after `maxMs`; tells which of the two happened. */
export async function waitUntil(
  idle: () => boolean,
  maxMs: number,
  stepMs = 100,
): Promise<boolean> {
  const end = Date.now() + maxMs;
  while (!idle()) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return true;
}
