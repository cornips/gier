import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { exitOnSignals, waitUntil } from '../src/lib/shutdown';

function setup(stop: () => Promise<void> | void, deadlineMs = 1_000) {
  const proc = new EventEmitter();
  const codes: number[] = [];
  let resolveExit: (code: number) => void = () => {};
  const exited = new Promise<number>((r) => (resolveExit = r));
  exitOnSignals(stop, {
    proc,
    deadlineMs,
    exit: (code) => {
      codes.push(code);
      resolveExit(code);
    },
    log: () => {},
  });
  return { proc, codes, exited };
}

describe('shutdown', () => {
  it('runs stop once on SIGTERM and exits 0', async () => {
    let calls = 0;
    const { proc, exited } = setup(async () => {
      calls++;
    });
    proc.emit('SIGTERM', 'SIGTERM');
    expect(await exited).toBe(0);
    expect(calls).toBe(1);
  });

  it('exits 1 when stop fails', async () => {
    const { proc, exited } = setup(() => {
      throw new Error('boom');
    });
    proc.emit('SIGINT', 'SIGINT');
    expect(await exited).toBe(1);
  });

  it('exits after the deadline when stop hangs', async () => {
    const { proc, exited } = setup(() => new Promise<void>(() => {}), 50);
    proc.emit('SIGTERM', 'SIGTERM');
    expect(await exited).toBe(1);
  });

  it('exits at once on a second signal', async () => {
    const { proc, codes } = setup(() => new Promise<void>(() => {}), 10_000);
    proc.emit('SIGTERM', 'SIGTERM');
    proc.emit('SIGTERM', 'SIGTERM');
    expect(codes).toEqual([1]);
  });

  it('waits until idle, or gives up', async () => {
    let busy = true;
    setTimeout(() => (busy = false), 30);
    expect(await waitUntil(() => !busy, 1_000, 5)).toBe(true);
    expect(await waitUntil(() => false, 30, 5)).toBe(false);
  });
});
