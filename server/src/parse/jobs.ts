import type { ParseBacklogEntry, TaskService } from '../tasks';
import type { MaintenanceLease } from '../maintenance';
import type { ParseExecutor } from './executor';
import { cachePromptVersion, type LlmParseCache } from './llm-cache';
import { MAX_LLM_CONCURRENCY, MIN_LLM_CONCURRENCY, modelIdFor, type LlmConfig } from './llm-config';
import { runL2Detailed } from './material';

// The 盘点 (inventory) parser job: after start-inventory, parse the run's materials in the background, PDFs first,
// then images. Local CPU-bound L1 (PDF reading and OCR) stays strictly serialized through the executor, while L2
// 模型兜底 checks SQLite content-addressed cache first and runs outbound HTTP calls with bounded concurrency
// (`llmConfig.concurrency`, clamped 1..4, ADR-0044 / #484). Each outcome is a fact appended through the task service,
// which bumps the revision and publishes the snapshot so the page shows per-material progress live.

export type ParseJobs = ReturnType<typeof createParseJobs>;

export type ParseJobsLlmOptions = {
  llmConfig?: LlmConfig | null;
  llmCache?: LlmParseCache | null;
};

type SemaphorePermit = { release: () => void };

function createSemaphore(limit: number) {
  const max = Math.max(MIN_LLM_CONCURRENCY, Math.min(MAX_LLM_CONCURRENCY, Math.floor(limit)));
  let active = 0;
  let aborted = false;
  const waiters: Array<(permit: SemaphorePermit | null) => void> = [];

  const makePermit = (): SemaphorePermit => {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        active -= 1;
        while (waiters.length > 0 && !aborted && active < max) {
          const next = waiters.shift()!;
          active += 1;
          next(makePermit());
        }
      },
    };
  };

  return {
    acquire(): Promise<SemaphorePermit | null> {
      if (aborted) return Promise.resolve(null);
      if (active < max) {
        active += 1;
        return Promise.resolve(makePermit());
      }
      return new Promise<SemaphorePermit | null>((resolve) => {
        waiters.push(resolve);
      });
    },
    abort() {
      aborted = true;
      while (waiters.length > 0) waiters.shift()!(null);
    },
  };
}

export function createParseJobs(
  serviceFor: (accountId: string) => TaskService,
  backlog: () => Promise<ParseBacklogEntry[]>,
  executor: ParseExecutor,
  acquireBackground: () => MaintenanceLease | null = () => ({ release: () => undefined }),
  options: ParseJobsLlmOptions = {},
) {
  // Per task: running, and whether another pass was requested meanwhile (a start-inventory racing the last lap).
  const running = new Map<string, { again: boolean; done: Promise<void> }>();
  const llmConfig = options.llmConfig ?? null;
  const llmCache = options.llmCache ?? null;
  const semaphore = llmConfig ? createSemaphore(llmConfig.concurrency) : null;
  const shutdown = new AbortController();
  let closed = false;
  let resuming: Promise<void> = Promise.resolve();

  async function drain(accountId: string, taskId: string): Promise<void> {
    const tasks = serviceFor(accountId);
    const useTwoPhase = llmConfig !== null && typeof executor.parseL1 === 'function';

    if (!useTwoPhase) {
      while (!closed) {
        // One material is one background write unit. An in-flight material drains, while the next one needs a fresh
        // admission and remains pending until the operator explicitly reopens the gate.
        const maintenance = acquireBackground();
        if (!maintenance) return;
        try {
          const next = await tasks.nextToParse(taskId);
          if (!next) return;
          const outcome = next.preset ?? (await executor.parse(next.input));
          if (closed) return;
          if (!(await tasks.recordParse(taskId, next.runId, next.input.materialId, outcome))) return;
        } finally {
          maintenance.release();
        }
      }
      return;
    }

    const activeLlm = llmConfig!;
    const parseL1 = executor.parseL1!;
    const inFlight = new Set<string>();
    const l2Tasks = new Set<Promise<void>>();
    let runAborted = false;
    let maintenanceDenied = false;

    try {
      while (!closed && !runAborted && !maintenanceDenied) {
        const maintenance = acquireBackground();
        if (!maintenance) {
          maintenanceDenied = true;
          break;
        }
        let transferred = false;
        let trackedMaterialId: string | null = null;
        try {
          const next = await tasks.nextToParse(taskId, inFlight);
          if (!next) {
            if (l2Tasks.size === 0) break;
            // All remaining materials are currently running L2 in flight; wait for them to record before checking again.
            maintenance.release();
            transferred = true;
            await Promise.all([...l2Tasks]);
            continue;
          }

          const materialId = next.input.materialId;
          inFlight.add(materialId);
          trackedMaterialId = materialId;

          if (next.preset) {
            if (!closed && !(await tasks.recordParse(taskId, next.runId, materialId, next.preset))) runAborted = true;
            continue;
          }

          // Phase 1 (strictly serialized): PDF/OCR L1 parse + escalation payload preparation.
          const { outcome: l1Outcome, escalation, modality: l1Modality } = await parseL1(next.input, { prepareEscalation: true });
          if (closed || runAborted) break;

          const modality =
            escalation?.modality ??
            l1Modality ??
            (l1Outcome.outcome === 'recognised' && l1Outcome.ocrBacked
              ? 'vision'
              : next.input.mime === 'application/pdf'
                ? 'text'
                : 'vision');
          const modelId = modelIdFor(activeLlm, modality);
          const promptVersion = cachePromptVersion(activeLlm, escalation?.l1 ?? l1Outcome);

          // Phase 2a: Content-addressed SQLite cache lookup before acquiring any outbound concurrency slot.
          // Checked even when `escalation === null` so manual 「用 AI 重新识别」 outcomes on L1-passing files survive
          // subsequent re-inventories with zero extra HTTP calls and zero value drift.
          if (llmCache && modelId && l1Outcome.outcome !== 'failed') {
            const cached = await llmCache.get(next.blobSha256, promptVersion, modelId);
            if (closed || runAborted) break;
            if (cached) {
              if (!(await tasks.recordParse(taskId, next.runId, materialId, cached))) runAborted = true;
              continue;
            }
          }

          if (!escalation || !modelId) {
            if (!(await tasks.recordParse(taskId, next.runId, materialId, l1Outcome))) runAborted = true;
            continue;
          }

          // Phase 2b: Bounded concurrent outbound L2 call (ownership of `maintenance` + `inFlight` transfers to the task).
          const permit = await semaphore!.acquire();
          if (!permit || closed || runAborted) {
            permit?.release();
            break;
          }

          transferred = true;
          trackedMaterialId = null;
          const runId = next.runId;
          const blobSha256 = next.blobSha256;
          const l2Promise = (async () => {
            try {
              const l2 = await runL2Detailed(escalation, activeLlm, { signal: shutdown.signal });
              if (closed) return;
              if (!l2.completed && l2.failureReason) {
                console.warn(
                  `[baox:llm] background L2 degraded (material=${materialId}, modality=${escalation.modality}, model=${modelId}, reason=${l2.failureReason})`,
                );
              }
              if (l2.completed && l2.modelId && llmCache) {
                await llmCache.put({
                  blobSha256,
                  promptVersion,
                  modelId: l2.modelId,
                  modality: escalation.modality,
                  outcome: l2.outcome,
                });
              }
              if (closed) return;
              if (!(await tasks.recordParse(taskId, runId, materialId, l2.outcome))) {
                runAborted = true;
              }
            } catch (error) {
              console.error(`L2 parse for task ${taskId} material ${materialId} failed:`, error);
              if (!closed) {
                if (!(await tasks.recordParse(taskId, runId, materialId, l1Outcome))) {
                  runAborted = true;
                }
              }
            } finally {
              inFlight.delete(materialId);
              permit.release();
              maintenance.release();
            }
          })();
          l2Tasks.add(l2Promise);
          void l2Promise.finally(() => l2Tasks.delete(l2Promise));
        } finally {
          if (trackedMaterialId !== null) inFlight.delete(trackedMaterialId);
          if (!transferred) maintenance.release();
        }
      }
    } finally {
      if (l2Tasks.size > 0) await Promise.allSettled([...l2Tasks]);
    }
  }

  function ensure(accountId: string, taskId: string): void {
    const current = running.get(taskId);
    if (current) {
      current.again = true;
      return;
    }
    const state = { again: false, done: Promise.resolve() };
    state.done = (async () => {
      try {
        do {
          state.again = false;
          await drain(accountId, taskId);
        } while (state.again && !closed);
      } catch (error) {
        console.error(`parser job for task ${taskId} stopped:`, error);
      } finally {
        running.delete(taskId);
      }
    })();
    running.set(taskId, state);
  }

  return {
    ensure,
    resumeAll(): void {
      resuming = backlog().then(
        (entries) => entries.forEach(({ accountId, taskId }) => ensure(accountId, taskId)),
        (error) => console.error('parser job resume failed:', error),
      );
    },
    // Stops after the material in flight, aborts pending L2 fetches, then releases the executor.
    async close(): Promise<void> {
      closed = true;
      shutdown.abort();
      semaphore?.abort();
      await resuming;
      await executor.close();
      while (running.size) await Promise.all([...running.values()].map((state) => state.done));
    },
  };
}
