import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { ParseOutcome } from './dispatch';
import type { Layout } from './layout';
import { LAYOUTS } from './layouts';
import type { LlmConfig } from './llm-config';
import { parseMaterial, runL1, type L1Options, type L1Result, type ParseInput, type ParseMaterialOptions } from './material';
import type { DocReaders } from './readers';
import { productionReaders } from './readers-production';

// Where parsing runs. The server uses one `worker_thread` for all tasks (ADR-0017), so HTTP stays responsive; it is
// started on demand and released after `idleMs` without work, which also releases OCR (#186) when a job ends.
// Tests may inject another executor (`inlineExecutor`, or a gated one).

export interface ParseExecutor {
  // Never rejects: a crash of the runtime is a retryable `failed` outcome.
  parse(input: ParseInput): Promise<ParseOutcome>;
  // Two-phase L1 seam (#484): executes CPU-bound L1 (PDF/OCR + optional escalation payload preparation) without
  // issuing outbound L2 HTTP requests so `jobs.ts` can check SQLite cache and run bounded-concurrency L2 calls.
  parseL1?(input: ParseInput, options?: L1Options): Promise<L1Result>;
  close(): Promise<void>;
}

export function inlineExecutor(
  layouts: readonly Layout[] = LAYOUTS,
  readers: DocReaders = productionReaders,
  options?: ParseMaterialOptions,
): ParseExecutor {
  return {
    parse: (input) => parseMaterial(input, readers, layouts, options),
    parseL1: (input, l1Options) =>
      runL1(input, readers, layouts, {
        ...(options?.prepareVisionImages ? { prepareVisionImages: options.prepareVisionImages } : {}),
        ...(options?.forceL2 ? { forceL2: options.forceL2 } : {}),
        ...l1Options,
      }),
    close: async () => {},
  };
}

// The built server ships `dist/parse-worker.mjs` next to `dist/main.mjs`. From source (tests, `pnpm dev`) the TS entry
// runs through tsx, resolved from the server package (the working directory of both).
function workerEntry(): { url: URL; execArgv: string[] } {
  const built = new URL('./parse-worker.mjs', import.meta.url);
  if (existsSync(fileURLToPath(built))) return { url: built, execArgv: [] };
  return { url: new URL('./worker.ts', import.meta.url), execArgv: ['--import', 'tsx'] };
}

export type WorkerRequest =
  | { id: number; phase?: 'full'; input: ParseInput; llmConfig?: LlmConfig | null }
  | { id: number; phase: 'l1'; input: ParseInput; prepareEscalation?: boolean; forceL2?: boolean };
// `ocrLoaded`: whether the worker has loaded the OCR models by the time it replies.
export type WorkerReply =
  | { id: number; phase?: 'full'; outcome: ParseOutcome; ocrLoaded: boolean }
  | { id: number; phase: 'l1'; result: L1Result; ocrLoaded: boolean };

// What the parse worker holds right now: whether it runs, and whether OCR is loaded in it.
export type WorkerState = { running: boolean; ocrLoaded: boolean };

type PendingRequest =
  | { phase: 'full'; resolve: (outcome: ParseOutcome) => void; target: Worker }
  | { phase: 'l1'; resolve: (result: L1Result) => void; target: Worker };

export function workerExecutor({ idleMs = 2000, llmConfig = null }: { idleMs?: number; llmConfig?: LlmConfig | null } = {}): ParseExecutor & { state(): WorkerState } {
  let worker: Worker | null = null;
  let idle: NodeJS.Timeout | null = null;
  let nextId = 0;
  // OCR lives in the worker, so it goes when the worker goes.
  let ocrLoaded = false;
  // Each request with the worker it was posted to: a worker that dies fails only its own requests. A released worker
  // exits a moment after `terminate()`, by which time the next one may already hold a new run's work.
  const waiting = new Map<number, PendingRequest>();

  const fail = (reason: string, target?: Worker) => {
    for (const [id, request] of waiting) {
      if (target && request.target !== target) continue;
      const failed: ParseOutcome = { outcome: 'failed', retryable: true, reason };
      if (request.phase === 'l1') request.resolve({ outcome: failed, escalation: null });
      else request.resolve(failed);
      waiting.delete(id);
    }
  };

  const scheduleRelease = () => {
    idle = setTimeout(() => {
      const current = worker;
      worker = null;
      ocrLoaded = false;
      if (current && waiting.size === 0) void current.terminate();
    }, idleMs);
    idle.unref();
  };

  const spawn = (): Worker => {
    const entry = workerEntry();
    const spawned = new Worker(entry.url, { execArgv: entry.execArgv });
    spawned.on('message', (reply: WorkerReply) => {
      if (worker === spawned) ocrLoaded = reply.ocrLoaded;
      const pending = waiting.get(reply.id);
      waiting.delete(reply.id);
      if (pending) {
        if (pending.phase === 'l1' && reply.phase === 'l1') pending.resolve(reply.result);
        else if (pending.phase === 'full' && reply.phase !== 'l1') pending.resolve(reply.outcome);
      }
      if (waiting.size === 0) scheduleRelease();
    });
    spawned.on('error', (error) => fail(`parse worker failed: ${error.message}`, spawned));
    spawned.on('exit', (code) => {
      if (worker === spawned) {
        worker = null;
        ocrLoaded = false;
      }
      fail(`parse worker exited (${code})`, spawned);
    });
    spawned.unref();
    return spawned;
  };

  const activeWorker = (): Worker => {
    if (idle) clearTimeout(idle);
    idle = null;
    worker ??= spawn();
    return worker;
  };

  return {
    state: () => ({ running: worker !== null, ocrLoaded }),
    parse(input) {
      const target = activeWorker();
      const id = nextId++;
      return new Promise<ParseOutcome>((resolve) => {
        waiting.set(id, { phase: 'full', resolve, target });
        target.postMessage({ id, phase: 'full', input, ...(llmConfig ? { llmConfig } : {}) } satisfies WorkerRequest);
      });
    },
    parseL1(input, l1Options = {}) {
      const target = activeWorker();
      const id = nextId++;
      return new Promise<L1Result>((resolve) => {
        waiting.set(id, { phase: 'l1', resolve, target });
        target.postMessage({
          id,
          phase: 'l1',
          input,
          ...(l1Options.prepareEscalation !== undefined ? { prepareEscalation: l1Options.prepareEscalation } : {}),
          ...(l1Options.forceL2 ? { forceL2: true } : {}),
        } satisfies WorkerRequest);
      });
    },
    async close() {
      if (idle) clearTimeout(idle);
      const current = worker;
      worker = null;
      ocrLoaded = false;
      fail('parse worker closed');
      if (current) await current.terminate();
    },
  };
}
