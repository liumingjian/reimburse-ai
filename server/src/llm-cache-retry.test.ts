import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { databasePath } from './data-dir';
import { openDatabase } from './db/database';
import { MIGRATIONS } from './db/migrations';
import { uncertainSave } from './erp/testing/fake-executor';
import type { ParseOutcome } from './parse/dispatch';
import type { ParseDoc, TextObservation } from './parse/doc';
import { inlineExecutor } from './parse/executor';
import { LAYOUTS } from './parse/layouts';
import { cachePromptVersion, createLlmCache } from './parse/llm-cache';
import type { LlmConfig } from './parse/llm-config';
import { pdfDoc } from './parse/pdf';
import type { DocReaders } from './parse/readers';
import { startFakeOpenAiServer, type FakeOpenAiServer } from './parse/testing/fake-openai';
import { api, byFileName, sample, type Upload } from './test/api';
import { tempDataDir } from './test/harness';
import { scenario, scenarioServer, type ScenarioServer } from './test/scenario';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function makeTagPdf(tag: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 600]);
  page.drawText(tag, { x: 40, y: 540, size: 12, font });
  return Buffer.from(await pdf.save());
}

async function makePhotoPng(rgb: { r: number; g: number; b: number } = { r: 240, g: 240, b: 238 }): Promise<Buffer> {
  return sharp({ create: { width: 160, height: 220, channels: 3, background: rgb } })
    .png()
    .toBuffer();
}

function linesDoc(lines: string[], mediaType: 'pdf' | 'image'): ParseDoc {
  const observations: TextObservation[] = lines.map((text, index) => ({
    id: `p1.${index + 1}`,
    page: 1,
    x: 36,
    y: 740 - index * 24,
    width: 300,
    height: 14,
    text,
    raw: text,
  }));
  return { mediaType, pageCount: 1, observations, codes: [] };
}

function routedReaders(byHash: Record<string, ParseDoc>): DocReaders {
  return {
    pdf: async (bytes) => byHash[sha256(bytes)] ?? pdfDoc(bytes),
    image: async (bytes) => byHash[sha256(bytes)] ?? { mediaType: 'image', pageCount: 1, observations: [], codes: [] },
  };
}

function llmFor(fakeServer: FakeOpenAiServer, overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    baseUrl: fakeServer.baseUrl,
    apiKey: 'scenario-key',
    textModel: 'fake-text-v1',
    visionModel: 'fake-vision-v1',
    timeoutMs: 5_000,
    concurrency: 3,
    ...overrides,
  };
}

const tempDirs: string[] = [];
const activeServers: ScenarioServer[] = [];
const activeFakes: FakeOpenAiServer[] = [];

function makeDataDir(): string {
  const dir = tempDataDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) await activeServers.pop()!.close();
  while (activeFakes.length > 0) await activeFakes.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('0031_llm_cache_and_reparse migration and SQLite L2 cache', () => {
  it('migrates 0030 → latest preserving parse_result rows, allowing multiple revisions per (run_id, material_id) while staying append-only, and supporting llm_parse_cache upsert', async () => {
    const dataDir = makeDataDir();
    const dbPath = databasePath(dataDir);
    const prior = new Kysely<any>({ dialect: new SqliteDialect({ database: new Database(dbPath) }) });
    const { error } = await new Migrator({ db: prior, provider: { getMigrations: async () => MIGRATIONS } }).migrateTo('0030_material_restoration');
    if (error) throw error;

    const at = '2026-12-01T10:00:00Z';
    const sha = 'b'.repeat(64);
    await sql`INSERT INTO account (account_id, display_name, created_at) VALUES ('acc-1', '测试账号', ${at})`.execute(prior);
    await sql`INSERT INTO task (task_id, account_id, name, home_city, lifecycle, revision, created_at, updated_at)
              VALUES ('t-1', 'acc-1', '测试任务', '杭州', 'open', 4, ${at}, ${at})`.execute(prior);
    await sql`INSERT INTO upload_batch (batch_id, task_id, account_id, no, uploaded_at)
              VALUES ('b-1', 't-1', 'acc-1', 1, ${at})`.execute(prior);
    await sql`INSERT INTO blob (sha256, size, mime, created_at) VALUES (${sha}, 128, 'application/pdf', ${at})`.execute(prior);
    await sql`INSERT INTO material (material_id, task_id, account_id, batch_id, blob_sha256, file_name, created_at)
              VALUES ('m-1', 't-1', 'acc-1', 'b-1', ${sha}, 'trip.pdf', ${at})`.execute(prior);
    await sql`INSERT INTO inventory_run (run_id, task_id, account_id, version_no, revision, started_at)
              VALUES ('run-1', 't-1', 'acc-1', 1, 3, ${at})`.execute(prior);
    await sql`INSERT INTO parse_result (result_id, task_id, account_id, run_id, material_id, outcome, kind, layout, parser_version, detail, revision, created_at)
              VALUES ('res-1', 't-1', 'acc-1', 'run-1', 'm-1', 'unrecognised', NULL, NULL, NULL, '{"outcome":"unrecognised","reason":"no_layout"}', 4, ${at})`.execute(prior);
    await prior.destroy();

    const db = await openDatabase(dbPath);
    try {
      // Existing parse_result row survived the table rebuild.
      const before = await db.selectFrom('parse_result').selectAll().where('run_id', '=', 'run-1').execute();
      expect(before).toHaveLength(1);
      expect(before[0]?.result_id).toBe('res-1');

      // Second parse_result row for the same (run_id, material_id) at a higher revision is now accepted.
      const reparsed: ParseOutcome = {
        outcome: 'recognised',
        kind: 'hotel_folio',
        layout: 'llm_fallback',
        parserVersion: '1',
        kindLabel: '酒店结账单',
        tier: 'l2',
        candidates: [],
        findings: [],
        missing: [],
      };
      await db
        .insertInto('parse_result')
        .values({
          result_id: 'res-2',
          task_id: 't-1',
          account_id: 'acc-1',
          run_id: 'run-1',
          material_id: 'm-1',
          outcome: 'recognised',
          kind: 'hotel_folio',
          layout: 'llm_fallback',
          parser_version: '1',
          detail: JSON.stringify(reparsed),
          revision: 5,
          created_at: at,
        })
        .execute();

      const after = await db.selectFrom('parse_result').select(['result_id', 'revision']).where('run_id', '=', 'run-1').orderBy('revision').execute();
      expect(after).toEqual([
        { result_id: 'res-1', revision: 4 },
        { result_id: 'res-2', revision: 5 },
      ]);

      // parse_result remains strictly append-only.
      await expect(sql`UPDATE parse_result SET outcome = 'failed' WHERE result_id = 'res-1'`.execute(db)).rejects.toThrow('append-only');
      await expect(sql`DELETE FROM parse_result WHERE result_id = 'res-1'`.execute(db)).rejects.toThrow('append-only');

      // llm_parse_cache reads, misses on version/model change, and supports upsert overwrite.
      const cache = createLlmCache(db);
      const pv = cachePromptVersion('1', { outcome: 'unrecognised', reason: 'no_layout' });
      expect(await cache.get(sha, pv, 'model-a')).toBeNull();

      await cache.put({ blobSha256: sha, promptVersion: pv, modelId: 'model-a', modality: 'text', outcome: reparsed });
      expect(await cache.get(sha, pv, 'model-a')).toEqual(reparsed);
      expect(await cache.get(sha, pv, 'model-b')).toBeNull();
      expect(await cache.get(sha, cachePromptVersion('2', { outcome: 'unrecognised', reason: 'no_layout' }), 'model-a')).toBeNull();
      // Bumping L1 parserVersion on an L1-anchored material also produces a distinct cache key.
      const l1v5: ParseOutcome = { ...reparsed, layout: 'labelled', parserVersion: '5' };
      const l1v6: ParseOutcome = { ...reparsed, layout: 'labelled', parserVersion: '6' };
      expect(cachePromptVersion('1', l1v5)).not.toBe(cachePromptVersion('1', l1v6));
      expect(cachePromptVersion({ promptVersion: '1' }, l1v5)).not.toBe(
        cachePromptVersion({ promptVersion: '1', reasoningEffort: 'high' }, l1v5),
      );

      const updated: ParseOutcome = { ...reparsed, kindLabel: '更新后的酒店结账单' };
      await cache.put({ blobSha256: sha, promptVersion: pv, modelId: 'model-a', modality: 'text', outcome: updated });
      expect(await cache.get(sha, pv, 'model-a')).toEqual(updated);
    } finally {
      await db.destroy();
    }
  });
});

describe('content-addressed L2 re-inventory cache and version/model invalidation (HTTP scenarios)', () => {
  it('reuses cached L2 results across re-inventories when adding a supplemental file, with zero duplicate HTTP calls and zero drift', async () => {
    const ridePdf = await makeTagPdf('cached-ride-1');
    const folioPng = await makePhotoPng({ r: 235, g: 235, b: 230 });
    const extraPdf = await makeTagPdf('supplemental-ride-2');
    const rideUpload: Upload = { name: '长尾行程单1.pdf', bytes: ridePdf, type: 'application/pdf' };
    const folioUpload: Upload = { name: '结账单照片.png', bytes: folioPng, type: 'image/png' };
    const extraUpload: Upload = { name: '补充行程单2.pdf', bytes: extraPdf, type: 'application/pdf' };

    const readers = routedReaders({
      [sha256(ridePdf)]: linesDoc(['小众出行1', '共1段 总额 69.19', '1 2026-06-15 上海市 虹桥 漕河泾 69.19'], 'pdf'),
      [sha256(folioPng)]: linesDoc(['某某酒店', '到达 2026-08-09', '离开 2026-08-22', '合计 3640.00'], 'image'),
      [sha256(extraPdf)]: linesDoc(['小众出行2', '共1段 总额 38.40', '1 2026-06-16 上海市 静安 徐家汇 38.40'], 'pdf'),
    });

    let callRound = 1;
    const fake = await startFakeOpenAiServer((req) => {
      if (req.model === 'fake-vision-v1') {
        // If re-called on round 2, would return a drifted checkIn date (2026-08-11) — cache MUST prevent drift!
        const checkIn = callRound === 1 ? '2026-08-09' : '2026-08-11';
        return {
          content: {
            kind: 'hotel_folio',
            hotelName: { value: '某某酒店', quote: '某某酒店' },
            checkIn: { value: checkIn, quote: `到达 ${checkIn}` },
            checkOut: { value: '2026-08-22', quote: '离开 2026-08-22' },
            folioTotal: { value: '3640.00', quote: '合计 3640.00' },
          },
        };
      }
      const userText = String(req.messages.find((m) => m.role === 'user')?.content ?? '');
      if (userText.includes('小众出行2')) {
        return {
          content: {
            kind: 'ride_itinerary',
            carrierLabel: { value: '小众出行2', quote: '小众出行2' },
            segmentCount: { value: '1', quote: '共1段' },
            itineraryTotal: { value: '38.40', quote: '总额 38.40' },
            segments: [
              {
                index: 1,
                date: { value: '2026-06-16', quote: '2026-06-16' },
                city: { value: '上海市', quote: '上海市' },
                origin: { value: '静安', quote: '静安' },
                destination: { value: '徐家汇', quote: '徐家汇' },
                amount: { value: '38.40', quote: '38.40' },
              },
            ],
          },
        };
      }
      const origin = callRound === 1 ? '虹桥' : '漂移起点';
      return {
        content: {
          kind: 'ride_itinerary',
          carrierLabel: { value: '小众出行1', quote: '小众出行1' },
          segmentCount: { value: '1', quote: '共1段' },
          itineraryTotal: { value: '69.19', quote: '总额 69.19' },
          segments: [
            {
              index: 1,
              date: { value: '2026-06-15', quote: '2026-06-15' },
              city: { value: '上海市', quote: '上海市' },
              origin: { value: origin, quote: origin },
              destination: { value: '漕河泾', quote: '漕河泾' },
              amount: { value: '69.19', quote: '69.19' },
            },
          ],
        },
      };
    });
    activeFakes.push(fake);

    const server = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake),
    });
    activeServers.push(server);

    const scene = await scenario(server).at('project', {
      materials: ['m01', folioUpload, 'm03', rideUpload],
      stayTrio: 'answered',
    });
    expect(fake.requests).toHaveLength(2);

    // Round 2: reopen upload, add supplemental L2 file + L1 invoice, re-inventory.
    callRound = 2;
    await scene.accept('reopen-upload');
    const http = api(() => scene.client);
    await http.upload(scene.task.taskId, [sample('m05'), extraUpload]);
    const reinv = await scene.run('start-inventory');

    // Only the 1 new L2 file (extraUpload) triggered an outbound HTTP call; the 2 unchanged blobs hit cache!
    expect(fake.requests).toHaveLength(3);
    expect(reinv.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({ date: '2026-08-09', endDate: '2026-08-22' });
    expect(reinv.lines.find((l) => l.grossAmount === '69.19')).toMatchObject({ origin: '虹桥', destination: '漕河泾' });
    expect(reinv.lines.find((l) => l.grossAmount === '38.40')).toMatchObject({ origin: '静安', destination: '徐家汇' });

    // Round 3: excluding another material and re-inventorying reuses cache for all remaining unchanged materials (0 new HTTP calls!).
    const extraMat = byFileName(reinv, extraUpload.name);
    await scene.accept('exclude-material', { materialId: extraMat.materialId });
    await scene.accept('reopen-upload');
    const afterExclude = await scene.run('start-inventory');
    expect(fake.requests).toHaveLength(3);
    expect(afterExclude.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({ date: '2026-08-09', endDate: '2026-08-22' });
    expect(afterExclude.lines.find((l) => l.grossAmount === '69.19')).toMatchObject({ origin: '虹桥', destination: '漕河泾' });
  });

  it('misses stale cache entries and runs fresh L2 extraction when model ID changes or prompt version is bumped', async () => {
    const dataDir = makeDataDir();
    const dbPath = databasePath(dataDir);
    const ridePdf = await makeTagPdf('versioned-ride');
    const rideUpload: Upload = { name: '版本行程单.pdf', bytes: ridePdf, type: 'application/pdf' };
    const readers = routedReaders({
      [sha256(ridePdf)]: linesDoc(['长尾出行', '共1段 总额 69.19', '1 2026-06-15 上海市 起点 终点 69.19'], 'pdf'),
    });

    let origin = '起点V1';
    const fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'ride_itinerary',
        carrierLabel: { value: '长尾出行', quote: '长尾出行' },
        segmentCount: { value: '1', quote: '共1段' },
        itineraryTotal: { value: '69.19', quote: '总额 69.19' },
        segments: [
          {
            index: 1,
            date: { value: '2026-06-15', quote: '2026-06-15' },
            city: { value: '上海市', quote: '上海市' },
            origin: { value: origin, quote: origin },
            destination: { value: '终点', quote: '终点' },
            amount: { value: '69.19', quote: '69.19' },
          },
        ],
      },
    }));
    activeFakes.push(fake);

    // Server 1: model-v1, promptVersion '1'
    const s1 = await scenarioServer({
      database: dbPath,
      dataDir,
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake, { textModel: 'model-v1', promptVersion: '1' }),
    });
    const scene1 = await scenario(s1).at('project', { materials: ['m03', rideUpload] });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.model).toBe('model-v1');
    expect(scene1.reached.lines[0]?.origin).toBe('起点V1');
    const taskId = scene1.task.taskId;
    const cookie = scene1.client.cookie;
    const account = scene1.client.account;
    await s1.app.close();
    await s1.db.destroy();

    // Server 2: changed model ID (model-v2, same promptVersion '1') -> cache miss!
    origin = '起点V2';
    const s2 = await scenarioServer({
      database: dbPath,
      dataDir,
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake, { textModel: 'model-v2', promptVersion: '1' }),
    });
    const { testClient } = await import('./test/harness');
    const client2 = testClient(s2.app, account, cookie);
    const scene2 = await scenario(s2, client2).of(taskId);
    await scene2.accept('reopen-upload');
    const afterModelChange = await scene2.run('start-inventory');
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1]?.model).toBe('model-v2');
    expect(afterModelChange.lines[0]?.origin).toBe('起点V2');
    await s2.app.close();
    await s2.db.destroy();

    // Server 3: bumped promptVersion ('2', same model-v2) -> cache miss!
    origin = '起点V3';
    const s3 = await scenarioServer({
      database: dbPath,
      dataDir,
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake, { textModel: 'model-v2', promptVersion: '2' }),
    });
    const client3 = testClient(s3.app, account, cookie);
    const scene3 = await scenario(s3, client3).of(taskId);
    await scene3.accept('reopen-upload');
    const afterPromptBump = await scene3.run('start-inventory');
    expect(fake.requests).toHaveLength(3);
    expect(afterPromptBump.lines[0]?.origin).toBe('起点V3');
    await s3.app.close();
    await s3.db.destroy();
  });
});

describe('per-material 「用 AI 重新识别」 (POST /api/tasks/:id/actions/reparse-material)', () => {
  it('bypasses cache, invokes L2 afresh, updates facts/associations/cache, supersedes stale edits, and preserves append-only parse_result history', async () => {
    const folioPng = await makePhotoPng({ r: 225, g: 225, b: 220 });
    const folioUpload: Upload = { name: '重试结账单.png', bytes: folioPng, type: 'image/png' };
    const readers = routedReaders({
      [sha256(folioPng)]: linesDoc(['某某商务酒店', '2026-08-09', '2026-08-22', '3640.00'], 'image'),
    });

    let attempt = 1;
    const fake = await startFakeOpenAiServer(() => {
      if (attempt === 1) {
        // First L2 read misreads checkIn as 2026-08-08 (and misses checkOut -> pending item open).
        return {
          content: {
            kind: 'hotel_folio',
            hotelName: { value: '某某商务酒店', quote: '某某商务酒店' },
            checkIn: { value: '2026-08-08', quote: '2026-08-08' },
            checkOut: null,
            folioTotal: { value: '3640.00', quote: '3640.00' },
          },
        };
      }
      // Manual 「用 AI 重新识别」 returns complete accurate fields.
      return {
        content: {
          kind: 'hotel_folio',
          hotelName: { value: '某某商务酒店', quote: '某某商务酒店' },
          checkIn: { value: '2026-08-09', quote: '2026-08-09' },
          checkOut: { value: '2026-08-22', quote: '2026-08-22' },
          folioTotal: { value: '3640.00', quote: '3640.00' },
        },
      };
    });
    activeFakes.push(fake);

    const server = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake),
    });
    activeServers.push(server);

    const scene = await scenario(server).at('pending', { materials: ['m01', folioUpload], stayTrio: 'answered' });
    const folio = byFileName(scene.reached, folioUpload.name);
    expect(fake.requests).toHaveLength(1);
    expect(folio.status).toBe('pending');
    expect(scene.reached.allowedActions).toContain('reparse_material');

    // Employee made a stale edit before clicking 「用 AI 重新识别」.
    await scene.accept('answer-pending', { itemId: `edit.${folio.materialId}.checkIn`, answer: { value: '2026-08-07' } });

    // Trigger cache-bypassing 「用 AI 重新识别」.
    attempt = 2;
    const reparsed = await scene.accept('reparse-material', { materialId: folio.materialId });
    expect(fake.requests).toHaveLength(2);
    expect(byFileName(reparsed, folioUpload.name)).toMatchObject({ status: 'ok', kind: 'hotel_folio' });
    expect(reparsed.pendingItems.filter((i) => i.status === 'open')).toEqual([]);
    expect(reparsed.stage).toBe('project');
    expect(reparsed.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({
      date: '2026-08-09',
      endDate: '2026-08-22',
      grossAmount: '3640.00',
      referenceMaterialIds: [folio.materialId],
    });

    // Both original and re-parsed parse_result rows remain in append-only history.
    const history = await server.db
      .selectFrom('parse_result')
      .select(['revision', 'outcome'])
      .where('material_id', '=', folio.materialId)
      .orderBy('revision')
      .execute();
    expect(history).toHaveLength(2);

    // Subsequent re-inventory reuses the updated cache entry with ZERO extra HTTP requests!
    await scene.accept('reopen-upload');
    const reinv = await scene.run('start-inventory');
    expect(fake.requests).toHaveLength(2);
    expect(reinv.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({
      date: '2026-08-09',
      endDate: '2026-08-22',
    });
  });

  it('preserves manual 「用 AI 重新识别」 results on L1-passing files across re-inventories with zero extra HTTP calls and zero drift', async () => {
    const l1FolioPng = await makePhotoPng({ r: 230, g: 232, b: 228 });
    const l1FolioUpload: Upload = { name: '高置信度水单.png', bytes: l1FolioPng, type: 'image/png' };
    const highOcrLines = (lines: string[]): ParseDoc => ({
      mediaType: 'image',
      pageCount: 1,
      codes: [],
      observations: lines.map((text, index) => ({
        id: `p1.${index + 1}`,
        page: 1,
        x: 36,
        y: 740 - index * 24,
        width: 300,
        height: 14,
        text,
        raw: text,
        score: 0.99,
      })),
    });
    const readers = routedReaders({
      // L1 hotel_folio/labelled succeeds cleanly with high OCR (>= 0.90), reading checkIn as 2026-08-08.
      [sha256(l1FolioPng)]: highOcrLines(['入住日期：2026-08-08', '离店日期：2026-08-22', '消费合计：3640.00']),
    });

    let round = 1;
    const fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'hotel_folio',
        checkIn: { value: round === 1 ? '2026-08-09' : '2026-08-12', quote: '入住日期：2026-08-09' },
        checkOut: { value: '2026-08-22', quote: '离店日期：2026-08-22' },
        folioTotal: { value: '3640.00', quote: '消费合计：3640.00' },
      },
    }));
    activeFakes.push(fake);

    const server = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake),
    });
    activeServers.push(server);

    // 1. Initial inventory stays 100% L1-local (0 OpenAI calls) and adopts L1's 2026-08-08.
    const scene = await scenario(server).at('project', {
      materials: ['m01', l1FolioUpload],
      stayTrio: 'answered',
    });
    expect(fake.requests).toHaveLength(0);
    expect(scene.reached.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({
      date: '2026-08-08',
      endDate: '2026-08-22',
    });

    // 2. Manual 「用 AI 重新识别」 calls L2 once and fixes checkIn to 2026-08-09.
    const folio = byFileName(scene.reached, l1FolioUpload.name);
    const reparsed = await scene.accept('reparse-material', { materialId: folio.materialId });
    expect(fake.requests).toHaveLength(1);
    expect(reparsed.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({
      date: '2026-08-09',
      endDate: '2026-08-22',
    });

    // 3. Reopen upload, add an extra file (m07 rail ticket), and re-inventory:
    // L1 still passes cleanly (escalation === null), yet cached manual L2 result MUST survive with 0 extra HTTP calls!
    round = 2;
    await scene.accept('reopen-upload');
    const http = api(() => scene.client);
    await http.upload(scene.task.taskId, [sample('m07')]);
    const reinv = await scene.run('start-inventory');

    expect(fake.requests).toHaveLength(1);
    expect(reinv.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({
      date: '2026-08-09',
      endDate: '2026-08-22',
    });
    expect(reinv.lines.some((l) => l.category.code === 'long_distance')).toBe(true);
  });

  it('enforces admission/refusal boundaries (before inventory, confirmed, after first ERP attempt, terminal states, stale token, excluded/missing)', async () => {
    const folioPng = await makePhotoPng({ r: 215, g: 215, b: 215 });
    const folioUpload: Upload = { name: '边界结账单.png', bytes: folioPng, type: 'image/png' };
    const readers = routedReaders({
      [sha256(folioPng)]: linesDoc(['某某酒店', '2026-08-09', '2026-08-22', '3640.00'], 'image'),
    });
    const fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'hotel_folio',
        checkIn: { value: '2026-08-09', quote: '2026-08-09' },
        checkOut: { value: '2026-08-22', quote: '2026-08-22' },
        folioTotal: { value: '3640.00', quote: '3640.00' },
      },
    }));
    activeFakes.push(fake);

    const server = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake),
    });
    activeServers.push(server);

    // 1. Before inventory (upload stage) -> not_ready, 0 L2 calls.
    const atUpload = await scenario(server).at('upload', { materials: ['m01', folioUpload] });
    const uploadFolio = byFileName(atUpload.reached, folioUpload.name);
    expect(atUpload.reached.allowedActions).not.toContain('reparse_material');
    expect(await atUpload.refused('reparse-material', { materialId: uploadFolio.materialId })).toEqual({ status: 400, code: 'not_ready' });
    expect(fake.requests).toHaveLength(0);

    // Voided task -> task_closed.
    expect((await atUpload.client.post(`/api/tasks/${atUpload.task.taskId}/abandon`, {})).status).toBe(200);
    expect(await atUpload.refused('reparse-material', { materialId: uploadFolio.materialId })).toEqual({ status: 400, code: 'task_closed' });

    // 2. Confirmed (actions stage, before ERP attempt) -> requires reopen first (reparse_locked).
    const atActions = await scenario(server).at('actions', { materials: ['m01', folioUpload], erp: uncertainSave });
    const actionsFolio = byFileName(atActions.reached, folioUpload.name);
    const reqsBeforeConfirmed = fake.requests.length;
    expect(atActions.reached.allowedActions).not.toContain('reparse_material');
    expect(await atActions.refused('reparse-material', { materialId: actionsFolio.materialId })).toEqual({ status: 400, code: 'reparse_locked' });
    expect(fake.requests).toHaveLength(reqsBeforeConfirmed);

    // Reopening upload + re-inventorying (0 extra L2 HTTP calls via cache!) unlocks 「用 AI 重新识别」 again before ERP.
    const reopenServer = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake),
    });
    activeServers.push(reopenServer);
    const confirmedBeforeReopen = await scenario(reopenServer).at('actions', { materials: ['m01', folioUpload] });
    const reopenFolio = byFileName(confirmedBeforeReopen.reached, folioUpload.name);
    const reqsAtConfirmed = fake.requests.length;
    expect(await confirmedBeforeReopen.refused('reparse-material', { materialId: reopenFolio.materialId })).toEqual({ status: 400, code: 'reparse_locked' });
    await confirmedBeforeReopen.accept('reopen-upload');
    const reInventoried = await confirmedBeforeReopen.run('start-inventory');
    expect(fake.requests).toHaveLength(reqsAtConfirmed);
    expect(reInventoried.allowedActions).toContain('reparse_material');
    const reparsedAfterReopen = await confirmedBeforeReopen.accept('reparse-material', { materialId: reopenFolio.materialId });
    expect(fake.requests).toHaveLength(reqsAtConfirmed + 1);
    expect(reparsedAfterReopen.confirmation.status).toBe('invalidated');

    // 3. After first ERP 动作尝试 started (reconcile stage) -> erp_started, 0 L2 calls.
    const reqsBeforeReconcile = fake.requests.length;
    const atReconcile = await atActions.run('start-erp-write');
    expect(atReconcile.stage).toBe('reconcile');
    expect(atReconcile.allowedActions).not.toContain('reparse_material');
    expect(await atActions.refused('reparse-material', { materialId: actionsFolio.materialId })).toEqual({ status: 400, code: 'erp_started' });
    expect(fake.requests).toHaveLength(reqsBeforeReconcile);

    // 4. Terminal done (ERP 草稿已交接) -> task_closed (use fresh server so m01 occupancy is independent).
    const doneServer = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake),
    });
    activeServers.push(doneServer);
    const atDone = await scenario(doneServer).at('done', { materials: ['m01', folioUpload] });
    const doneFolio = byFileName(atDone.reached, folioUpload.name);
    expect(await atDone.refused('reparse-material', { materialId: doneFolio.materialId })).toEqual({ status: 400, code: 'task_closed' });

    // 5. Missing material, excluded material, and stale stepToken on open inventoried task.
    const projServer = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake),
    });
    activeServers.push(projServer);
    const atProject = await scenario(projServer).at('project', { materials: ['m01', folioUpload] });
    const projFolio = byFileName(atProject.reached, folioUpload.name);
    const reqsBeforeEdge = fake.requests.length;
    expect(await atProject.refused('reparse-material', { materialId: 'nonexistent-material' })).toEqual({ status: 400, code: 'material_not_found' });
    const staleResp = await atProject.act('reparse-material', { materialId: projFolio.materialId }, `${atProject.task.taskId}.0`);
    expect(staleResp.status).toBe(409);
    await atProject.accept('exclude-material', { materialId: projFolio.materialId });
    expect(await atProject.refused('reparse-material', { materialId: projFolio.materialId })).toEqual({ status: 400, code: 'material_excluded' });
    expect(fake.requests).toHaveLength(reqsBeforeEdge);
  });

  it('degrades gracefully without corrupting existing material facts when L2 is unconfigured, returns HTTP 500, or material is ineligible', async () => {
    const folioPng = await makePhotoPng({ r: 205, g: 210, b: 215 });
    const folioUpload: Upload = { name: '降级结账单.png', bytes: folioPng, type: 'image/png' };
    const readers = routedReaders({
      [sha256(folioPng)]: linesDoc(['某某酒店', '2026-08-09', '2026-08-22', '3640.00'], 'image'),
    });

    // Part A: L2 unconfigured (llmConfig: null).
    const unconfiguredServer = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: null,
    });
    activeServers.push(unconfiguredServer);
    const unconfScene = await scenario(unconfiguredServer).at('pending', { materials: ['m01', folioUpload], stayTrio: 'open' });
    const unconfFolio = byFileName(unconfScene.reached, folioUpload.name);
    const beforeUnconf = await unconfScene.snapshot();
    const unconfResp = await unconfScene.act('reparse-material', { materialId: unconfFolio.materialId });
    expect(unconfResp.status).toBe(400);
    const unconfBody = (await unconfResp.json()) as { error: { code: string }; snapshot?: unknown };
    expect(unconfBody.error.code).toBe('ai_unconfigured');
    expect(unconfBody.snapshot).toEqual(beforeUnconf);
    expect(await unconfScene.snapshot()).toEqual(beforeUnconf);

    // Part B: L2 initially succeeds, then fails with HTTP 500 on manual retry -> existing facts & cache stay intact!
    let failNow = false;
    const fake = await startFakeOpenAiServer(() => {
      if (failNow) return { status: 500, json: { error: { message: 'provider down' } } };
      return {
        content: {
          kind: 'hotel_folio',
          hotelName: { value: '某某酒店', quote: '某某酒店' },
          checkIn: { value: '2026-08-09', quote: '2026-08-09' },
          checkOut: { value: '2026-08-22', quote: '2026-08-22' },
          folioTotal: { value: '3640.00', quote: '3640.00' },
        },
      };
    });
    activeFakes.push(fake);

    const server = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers),
      llmConfig: llmFor(fake),
    });
    activeServers.push(server);

    const scene = await scenario(server).at('project', { materials: ['m01', folioUpload] });
    const folio = byFileName(scene.reached, folioUpload.name);
    const invoice = byFileName(scene.reached, sample('m01').name);
    const intactBefore = await scene.snapshot();

    // Clean text-layer vat_invoice is refused cleanly without touching facts or calling L2.
    expect(await scene.refused('reparse-material', { materialId: invoice.materialId })).toEqual({ status: 400, code: 'reparse_not_applicable' });
    expect(fake.requests).toHaveLength(1);

    // Manual retry while provider returns HTTP 500 -> refused cleanly with intact snapshot; facts & cache untouched!
    failNow = true;
    const failResp = await scene.act('reparse-material', { materialId: folio.materialId });
    expect(failResp.status).toBe(400);
    const failBody = (await failResp.json()) as { error: { code: string }; snapshot?: unknown };
    expect(failBody.error.code).toBe('ai_reparse_failed');
    expect(failBody.snapshot).toEqual(intactBefore);
    expect(await scene.snapshot()).toEqual(intactBefore);

    // Even after a failed retry, the previously cached valid outcome is STILL intact on re-inventory!
    await scene.accept('reopen-upload');
    const reinv = await scene.run('start-inventory');
    expect(reinv.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({
      date: '2026-08-09',
      endDate: '2026-08-22',
      grossAmount: '3640.00',
    });
  });
});
