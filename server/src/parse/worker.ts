import { parentPort } from 'node:worker_threads';
import type { WorkerReply, WorkerRequest } from './executor';
import { parseMaterial, runL1 } from './material';
import { ocrLoaded } from './ocr';
import { productionReaders } from './readers-production';

// The parse `worker_thread` (ADR-0017): one material at a time, in arrival order so CPU-bound OCR stays serialized.
// Built to `dist/parse-worker.mjs`.
const port = parentPort;
if (!port) throw new Error('parse worker must run in a worker_thread');

let queue: Promise<void> = Promise.resolve();
port.on('message', (request: WorkerRequest) => {
  queue = queue.then(async () => {
    if (request.phase === 'l1') {
      const result = await runL1(request.input, productionReaders, undefined, {
        ...(request.prepareEscalation !== undefined ? { prepareEscalation: request.prepareEscalation } : {}),
        ...(request.forceL2 ? { forceL2: true } : {}),
      });
      port.postMessage({ id: request.id, phase: 'l1', result, ocrLoaded: ocrLoaded() } satisfies WorkerReply);
      return;
    }
    const outcome = await parseMaterial(request.input, productionReaders, undefined, { llm: request.llmConfig ?? null });
    port.postMessage({ id: request.id, phase: 'full', outcome, ocrLoaded: ocrLoaded() } satisfies WorkerReply);
  });
});
