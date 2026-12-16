// Waiting primitives shared by the executor. The real ERP needs real waits (settling grids, lazy sections,
// the invoice assistant); tests on the fake ERP pass a fast pace instead of editing the waits themselves.

import { MANUAL_STOP_CODE } from '@baox/contract';
import { ExecutorError } from './page';

export type Pace = {
  /** Quiet period used to decide that a grid has stopped recalculating. */
  quietMs: number;
  /** Poll interval of every wait-for-condition loop. */
  pollMs: number;
  /** Fixed settle sleeps the real ERP needs after clicks (section anchors, menus, dialogs). */
  settleMs: number;
  /** Upper bound for waits on slow ERP work (navigation, the invoice assistant, recognition). */
  longMs: number;
};

export const DEFAULT_PACE: Pace = { quietMs: 900, pollMs: 300, settleMs: 1200, longMs: 90_000 };

/** Raised when a running ERP job is manually stopped (ADR-0046). Subclasses `ExecutorError` so probe loops rethrow it. */
export class ManualStopError extends ExecutorError {
  constructor(message = '你手动停止了本次执行。') {
    super(MANUAL_STOP_CODE, message);
    this.name = 'ManualStopError';
  }
}

export function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new ManualStopError();
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(abortError(signal));
  const onAbort = () => {
    clearTimeout(timer);
    reject(abortError(signal));
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** Return the last readable observation at timeout; three consecutive read errors stop the wait. */
export async function waitFor<T>(probe: () => Promise<T>, ok: (value: T) => boolean, ms: number, pollMs = 300, signal?: AbortSignal): Promise<T> {
  const deadline = Date.now() + ms;
  let failures = 0;
  for (;;) {
    throwIfAborted(signal);
    let last: T;
    try {
      last = await probe();
      failures = 0;
    } catch (error) {
      if (signal?.aborted || error instanceof ManualStopError) throw error;
      if (++failures >= 3 || Date.now() >= deadline) throw error;
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
      continue;
    }
    throwIfAborted(signal);
    if (ok(last) || Date.now() >= deadline) return last;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
  }
}
