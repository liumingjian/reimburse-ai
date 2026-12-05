import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../db/database';
import { createTaskService } from '../tasks';
import { tempDataDir } from '../test/harness';
import { rmSync } from 'node:fs';
import type { ParseDoc, TextObservation } from './doc';
import { inlineExecutor, workerExecutor } from './executor';
import { createParseJobs } from './jobs';
import { LAYOUTS } from './layouts';
import { createLlmCache } from './llm-cache';
import type { LlmConfig } from './llm-config';
import type { DocReaders } from './readers';
import { startFakeOpenAiServer, type FakeOpenAiServer } from './testing/fake-openai';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function makeTagPdf(tag: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 600]);
  page.drawText(tag, { x: 40, y: 540, size: 12, font });
  return new Uint8Array(await pdf.save());
}

function linesDoc(lines: string[], mediaType: 'pdf' | 'image' = 'pdf'): ParseDoc {
  const observations: TextObservation[] = lines.map((text, index) => ({
    id: `p1.${index + 1}`,
    page: 1,
    x: 40,
    y: 740 - index * 24,
    width: 300,
    height: 14,
    text,
    raw: text,
  }));
  return { mediaType, pageCount: 1, observations, codes: [] };
}

function itineraryContent(tag: string, amount: string) {
  return {
    kind: 'ride_itinerary',
    carrierLabel: { value: `平台${tag}`, quote: `平台${tag}` },
    segmentCount: { value: '1', quote: '共1段' },
    itineraryTotal: { value: amount, quote: `合计 ${amount}` },
    segments: [
      {
        index: 1,
        date: { value: '2026-06-15', quote: '2026-06-15' },
        city: { value: '上海市', quote: '上海市' },
        origin: { value: `起点${tag}`, quote: `起点${tag}` },
        destination: { value: `终点${tag}`, quote: `终点${tag}` },
        amount: { value: amount, quote: amount },
      },
    ],
  };
}

let fake: FakeOpenAiServer | null = null;
let db: Db | null = null;
const dirs: string[] = [];

afterEach(async () => {
  await fake?.close();
  fake = null;
  await db?.destroy();
  db = null;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function setupAccountDb() {
  const dataDir = tempDataDir();
  dirs.push(dataDir);
  db = await openDatabase(':memory:');
  await db
    .insertInto('account')
    .values({
      account_id: 'acc-1',
      display_name: '测试员工',
      created_at: '2026-12-01T10:00:00Z',
      username: 'tester',
      password_hash: null,
      role: 'admin',
      active: 1,
      approved: 1,
      must_change_password: 0,
    })
    .execute();
  return { db, dataDir };
}

async function waitInventoryDone(tasks: ReturnType<typeof createTaskService>, taskId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snap = await tasks.snapshot(taskId);
    if (snap.inventory.status === 'done') return snap;
    if (Date.now() > deadline) throw new Error('inventory timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
}

function llmFor(server: FakeOpenAiServer, overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    baseUrl: server.baseUrl,
    apiKey: 'test-key',
    textModel: 'fake-text',
    visionModel: 'fake-vision',
    timeoutMs: 5_000,
    concurrency: 3,
    ...overrides,
  };
}

describe('two-phase ParseJobs: bounded L2 concurrency, serialized L1, and SQLite cache', () => {
  it('runs outbound L2 requests concurrently up to llmConfig.concurrency (3 and 4) while keeping L1 strictly serialized', async () => {
    const { db: testDb, dataDir } = await setupAccountDb();
    const pdfs = await Promise.all(['A', 'B', 'C', 'D', 'E', 'F'].map(async (tag, i) => ({ tag, amount: `${(20 + i).toFixed(2)}`, bytes: await makeTagPdf(`trip-${tag}`) })));

    let l1InFlight = 0;
    let maxL1InFlight = 0;
    const docsByHash = new Map<string, ParseDoc>(
      pdfs.map(({ tag, amount, bytes }) => [
        sha256(bytes),
        linesDoc([`平台${tag}`, '共1段', `合计 ${amount}`, `2026-06-15 上海市 起点${tag} 终点${tag} ${amount}`]),
      ]),
    );
    const readers: DocReaders = {
      pdf: async (bytes) => {
        l1InFlight += 1;
        if (l1InFlight > maxL1InFlight) maxL1InFlight = l1InFlight;
        await new Promise((r) => setTimeout(r, 8));
        l1InFlight -= 1;
        return docsByHash.get(sha256(bytes)) ?? linesDoc(['unknown']);
      },
      image: async () => linesDoc([], 'image'),
    };

    fake = await startFakeOpenAiServer(async (req) => {
      const userText = String(req.messages.find((m) => m.role === 'user')?.content ?? '');
      const found = pdfs.find((p) => userText.includes(`平台${p.tag}`));
      return {
        delayMs: 90,
        content: found ? itineraryContent(found.tag, found.amount) : { kind: 'unknown' },
      };
    });

    const tasks = createTaskService(testDb, dataDir, 'acc-1');
    const created = await tasks.create('杭州');
    const uploaded = await tasks.upload(
      created.task.taskId,
      pdfs.map(({ tag, bytes }) => ({ fileName: `trip-${tag}.pdf`, mime: 'application/pdf', bytes })),
    );
    await tasks.startInventory(created.task.taskId, uploaded.step.stepToken);

    const cache = createLlmCache(testDb);
    const jobs = createParseJobs(
      () => tasks,
      async () => [],
      inlineExecutor(LAYOUTS, readers),
      undefined,
      { llmConfig: llmFor(fake, { concurrency: 3 }), llmCache: cache },
    );

    try {
      jobs.ensure('acc-1', created.task.taskId);
      const done = await waitInventoryDone(tasks, created.task.taskId);

      // Bounded L2 concurrency: reached 3 in flight, never exceeded 3; L1 strictly serialized (1).
      expect(fake.requests).toHaveLength(6);
      expect(fake.maxInFlight).toBe(3);
      expect(maxL1InFlight).toBe(1);
      expect(done.materials).toHaveLength(6);
      expect(done.materials.every((m) => m.kind === 'ride_itinerary' && m.layout === 'llm_fallback')).toBe(true);

      // Re-inventory with all 6 unchanged blobs hits SQLite cache -> 0 new outbound HTTP calls!
      const reopened = await tasks.reopenUpload(created.task.taskId, done.step.stepToken);
      await tasks.startInventory(created.task.taskId, reopened.step.stepToken);
      jobs.ensure('acc-1', created.task.taskId);
      const reDone = await waitInventoryDone(tasks, created.task.taskId);
      expect(fake.requests).toHaveLength(6);
      expect(reDone.materials.every((m) => m.kind === 'ride_itinerary')).toBe(true);
    } finally {
      await jobs.close();
    }

    // Also verify concurrency = 4 with a different model ID (cache miss -> 6 fresh requests at concurrency 4).
    fake.reset();
    const reopened2 = await tasks.reopenUpload(created.task.taskId, (await tasks.snapshot(created.task.taskId)).step.stepToken);
    await tasks.startInventory(created.task.taskId, reopened2.step.stepToken);
    const jobs4 = createParseJobs(
      () => tasks,
      async () => [],
      inlineExecutor(LAYOUTS, readers),
      undefined,
      { llmConfig: llmFor(fake, { textModel: 'fake-text-v2', concurrency: 4 }), llmCache: cache },
    );
    try {
      jobs4.ensure('acc-1', created.task.taskId);
      await waitInventoryDone(tasks, created.task.taskId);
      expect(fake.requests).toHaveLength(6);
      expect(fake.maxInFlight).toBe(4);
      expect(maxL1InFlight).toBe(1);
    } finally {
      await jobs4.close();
    }
  });

  it('never caches transient L2 errors (HTTP 500) so recovery succeeds on next run, while caching completed unknown decisions', async () => {
    const { db: testDb, dataDir } = await setupAccountDb();
    const failPdf = await makeTagPdf('fail-then-ok');
    const unknownPdf = await makeTagPdf('genuinely-unknown');

    const docsByHash = new Map<string, ParseDoc>([
      [sha256(failPdf), linesDoc(['平台X', '共1段', '合计 35.00', '2026-06-15 上海市 起点X 终点X 35.00'])],
      [sha256(unknownPdf), linesDoc(['无关说明文档', '请妥善保管'])],
    ]);
    const readers: DocReaders = {
      pdf: async (bytes) => docsByHash.get(sha256(bytes)) ?? linesDoc(['empty']),
      image: async () => linesDoc([], 'image'),
    };

    let failFirst = true;
    fake = await startFakeOpenAiServer((req) => {
      const userText = String(req.messages.find((m) => m.role === 'user')?.content ?? '');
      if (userText.includes('平台X')) {
        if (failFirst) {
          failFirst = false;
          return { status: 500, json: { error: { message: 'temporary upstream outage' } } };
        }
        return { content: itineraryContent('X', '35.00') };
      }
      return { content: { kind: 'unknown' } };
    });

    const tasks = createTaskService(testDb, dataDir, 'acc-1');
    const created = await tasks.create('杭州');
    const uploaded = await tasks.upload(created.task.taskId, [
      { fileName: 'trip-x.pdf', mime: 'application/pdf', bytes: failPdf },
      { fileName: 'notes.pdf', mime: 'application/pdf', bytes: unknownPdf },
    ]);
    await tasks.startInventory(created.task.taskId, uploaded.step.stepToken);

    const cache = createLlmCache(testDb);
    const jobs = createParseJobs(
      () => tasks,
      async () => [],
      inlineExecutor(LAYOUTS, readers),
      undefined,
      { llmConfig: llmFor(fake), llmCache: cache },
    );

    try {
      jobs.ensure('acc-1', created.task.taskId);
      const first = await waitInventoryDone(tasks, created.task.taskId);
      expect(fake.requests).toHaveLength(2);
      // Both unrecognised in run 1 (trip-x failed transiently, notes returned unknown).
      expect(first.materials.every((m) => m.kind === null)).toBe(true);

      // Run 2: trip-x was NOT cached so it retries and succeeds; notes WAS cached so it makes 0 extra HTTP requests!
      const reopened = await tasks.reopenUpload(created.task.taskId, first.step.stepToken);
      await tasks.startInventory(created.task.taskId, reopened.step.stepToken);
      jobs.ensure('acc-1', created.task.taskId);
      const second = await waitInventoryDone(tasks, created.task.taskId);

      expect(fake.requests).toHaveLength(3);
      expect(second.materials.find((m) => m.fileName === 'trip-x.pdf')?.kind).toBe('ride_itinerary');
      expect(second.materials.find((m) => m.fileName === 'notes.pdf')?.kind).toBeNull();
    } finally {
      await jobs.close();
    }
  });

  it('runs L1 in real worker_thread via workerExecutor.parseL1 and executes L2 concurrently in main process', async () => {
    const { db: testDb, dataDir } = await setupAccountDb();
    const pdfs = await Promise.all(['1', '2', '3'].map(async (id) => ({ id, bytes: await makeTagPdf(`WorkerTrip-${id} Total 25.00`) })));

    fake = await startFakeOpenAiServer((req) => {
      const text = String(req.messages.find((m) => m.role === 'user')?.content ?? '');
      const id = text.match(/WorkerTrip-(\d)/)?.[1] ?? '0';
      return {
        delayMs: 70,
        content: {
          kind: 'ride_itinerary',
          carrierLabel: { value: `网约车${id}`, quote: `WorkerTrip-${id}` },
          segmentCount: { value: '1', quote: '1' },
          itineraryTotal: { value: '25.00', quote: 'Total 25.00' },
          segments: [
            {
              index: 1,
              date: { value: '2026-06-15', quote: '2026-06-15' },
              city: { value: '上海市', quote: '上海市' },
              origin: { value: '起点A', quote: '起点A' },
              destination: { value: '终点B', quote: '终点B' },
              amount: { value: '25.00', quote: '25.00' },
            },
          ],
        },
      };
    });

    const tasks = createTaskService(testDb, dataDir, 'acc-1');
    const created = await tasks.create('杭州');
    const uploaded = await tasks.upload(
      created.task.taskId,
      pdfs.map(({ id, bytes }) => ({ fileName: `worker-${id}.pdf`, mime: 'application/pdf', bytes })),
    );
    await tasks.startInventory(created.task.taskId, uploaded.step.stepToken);

    const executor = workerExecutor({ idleMs: 200 });
    const jobs = createParseJobs(
      () => tasks,
      async () => [],
      executor,
      undefined,
      { llmConfig: llmFor(fake, { concurrency: 3 }), llmCache: createLlmCache(testDb) },
    );
    try {
      jobs.ensure('acc-1', created.task.taskId);
      const done = await waitInventoryDone(tasks, created.task.taskId, 15_000);
      expect(fake.requests).toHaveLength(3);
      expect(fake.maxInFlight).toBeGreaterThanOrEqual(2);
      expect(fake.maxInFlight).toBeLessThanOrEqual(3);
      expect(done.materials.every((m) => m.kind === 'ride_itinerary')).toBe(true);
    } finally {
      await jobs.close();
    }
  });
});
