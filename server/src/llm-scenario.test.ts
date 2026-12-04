import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovedPreview, FillPlan, ResultEvent } from '@baox/erp-executor/protocol';
import { TEST_ERP_ACCOUNT } from './erp/testing/fake-executor';
import type { ParseDoc, TextObservation } from './parse/doc';
import { inlineExecutor } from './parse/executor';
import { LAYOUTS } from './parse/layouts';
import type { LlmConfig } from './parse/llm-config';
import { pdfDoc } from './parse/pdf';
import type { DocReaders } from './parse/readers';
import { startFakeOpenAiServer, type FakeOpenAiServer } from './parse/testing/fake-openai';
import { api, byFileName, sample, type Upload } from './test/api';
import { createTestServer } from './test/harness';
import { scenario, scenarioServer, type ScenarioServer } from './test/scenario';

let server: ScenarioServer | null = null;
let fake: FakeOpenAiServer | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
  await fake?.close();
  fake = null;
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function makeBlankPdf(tag: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(tag);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 600]);
  page.drawText(tag, { x: 40, y: 540, size: 12, font });
  return Buffer.from(await pdf.save());
}

async function makePhotoPng(rgb: { r: number; g: number; b: number } = { r: 242, g: 242, b: 240 }): Promise<Buffer> {
  return sharp({
    create: { width: 200, height: 280, channels: 3, background: rgb },
  })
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

function llmFor(fakeServer: FakeOpenAiServer, overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    baseUrl: fakeServer.baseUrl,
    apiKey: 'scenario-key',
    textModel: 'fake-text-model',
    visionModel: 'fake-vision-model',
    timeoutMs: 5_000,
    concurrency: 3,
    ...overrides,
  };
}

function routedReaders(byHash: Record<string, ParseDoc>): DocReaders {
  return {
    pdf: async (bytes) => byHash[sha256(bytes)] ?? pdfDoc(bytes),
    image: async (bytes) => byHash[sha256(bytes)] ?? { mediaType: 'image', pageCount: 1, observations: [], codes: [] },
  };
}

describe('L2 模型兜底 public HTTP scenarios', () => {
  it('rescues a long-tail text-layer PDF 行程单 and a photographed 结账单, keeps all model:* fields fact_correctable, enforces L3 edits, and flows into 打印稿 and ERP plans', async () => {
    const ridePdfBytes = await makeBlankPdf('long-tail-ride');
    const folioPngBytes = await makePhotoPng();
    const rideUpload: Upload = { name: '长尾行程单.pdf', bytes: ridePdfBytes, type: 'application/pdf' };
    const folioUpload: Upload = { name: '酒店水单照片.png', bytes: folioPngBytes, type: 'image/png' };

    const readers = routedReaders({
      [sha256(ridePdfBytes)]: linesDoc(
        [
          '小众出行乘车清单',
          '联系电话：13899998888  申请日期：2026-06-16',
          '共2段行程 总额 69.19 元',
          '1 | 2026-06-15 08:30 | 上海市 | 虹桥枢纽 -> 漕河泾 | 39.19',
          '2 | 2026-06-15 18:10 | 上海市 | 漕河泾 -> 静安寺 | 30.00',
        ],
        'pdf',
      ),
      [sha256(folioPngBytes)]: linesDoc(['某某商务宾馆', '到达 2026-08-09', '离开 2026-08-22', '合计 3640.00'], 'image'),
    });

    fake = await startFakeOpenAiServer((req) => {
      if (req.model === 'fake-text-model') {
        return {
          content: {
            kind: 'ride_itinerary',
            carrierLabel: { value: '小众出行', quote: '小众出行乘车清单' },
            applyDate: { value: '2026-06-16', quote: '申请日期：2026-06-16' },
            segmentCount: { value: '2', quote: '共2段行程' },
            itineraryTotal: { value: '69.19', quote: '总额 69.19 元' },
            segments: [
              {
                index: 1,
                date: { value: '2026-06-15', quote: '2026-06-15 08:30' },
                time: { value: '08:30', quote: '2026-06-15 08:30' },
                city: { value: '上海市', quote: '上海市' },
                origin: { value: '虹桥枢纽', quote: '虹桥枢纽' },
                destination: { value: '漕河泾', quote: '漕河泾' },
                amount: { value: '39.19', quote: '39.19' },
              },
              {
                index: 2,
                date: { value: '2026-06-15', quote: '2026-06-15 18:10' },
                time: { value: '18:10', quote: '2026-06-15 18:10' },
                city: { value: '上海市', quote: '上海市' },
                origin: { value: '漕河泾', quote: '漕河泾' },
                destination: { value: '静安寺', quote: '静安寺' },
                amount: { value: '30.00', quote: '30.00' },
              },
            ],
          },
        };
      }
      return {
        content: {
          kind: 'hotel_folio',
          hotelName: { value: '某某商务宾馆', quote: '某某商务宾馆' },
          checkIn: { value: '2026-08-09', quote: '到达 2026-08-09' },
          checkOut: { value: '2026-08-22', quote: '离开 2026-08-22' },
          folioTotal: { value: '3640.00', quote: '合计 3640.00' },
        },
      };
    });

    const captured: { plan: FillPlan | null; preview: ApprovedPreview | null } = { plan: null, preview: null };
    server = await scenarioServer({
      parser: inlineExecutor(LAYOUTS, readers, { llm: llmFor(fake) }),
      erpExecutor: async (plan, channel) => {
        captured.plan = plan;
        await channel.emit({ type: 'step', step: 'login', status: 'done' });
        await channel.emit({ type: 'step', step: 'catalog', status: 'done' });
        await channel.emit({
          type: 'attempt_started',
          attemptId: `${plan.jobId}.import`,
          action: 'import',
          preconditions: { targetId: 'erp-page-1', url: `${plan.erpOrigin}/k3cloud/html5/index.aspx`, formInstanceId: 'form-1', formMode: 'new', billNo: null, receiptRowCount: 0, detailRowCount: 1 },
          expectedPostconditions: {},
          compatibility: plan.compatibility,
          erpAccount: TEST_ERP_ACCOUNT,
        });
        const verdict = await channel.emit({
          type: 'readback',
          stage: 'after_import',
          readings: {
            formMode: { readable: true, value: 'new' },
            billNo: { readable: true, value: null },
            receiptsGrid: {
              ok: true,
              columns: [{ label: '收票单' }, { label: '发票号码' }, { label: '不含税金额' }, { label: '税额' }, { label: '价税合计' }],
              rows: [
                { kind: 'data', values: { 收票单: 'SP-001', 发票号码: '26312000000098127734', 不含税金额: '3433.96', 税额: '206.04', 价税合计: '3640.00' } },
                { kind: 'data', values: { 收票单: 'SP-002', 发票号码: '26312000000101557402', 不含税金额: '67.18', 税额: '2.01', 价税合计: '69.19' } },
              ],
            },
            detailGrid: { ok: true, columns: [], rows: [] },
          },
        });
        if (verdict && 'preview' in verdict && verdict.preview) captured.preview = verdict.preview;
        await channel.emit({ type: 'step', step: 'import', status: 'done' });
        await channel.emit({
          type: 'attempt_started',
          attemptId: `${plan.jobId}.fill`,
          action: 'fill',
          preconditions: { targetId: 'erp-page-1', url: `${plan.erpOrigin}/k3cloud/html5/index.aspx`, formInstanceId: 'form-1', formMode: 'new', billNo: null, receiptRowCount: plan.invoices.length, detailRowCount: 1 },
          expectedPostconditions: {},
          compatibility: plan.compatibility,
          erpAccount: TEST_ERP_ACCOUNT,
        });
        await channel.emit({ type: 'step', step: 'fill', status: 'done' });
        await channel.emit({ type: 'step', step: 'handover', status: 'done' });
        await channel.emit({
          type: 'attempt_started',
          attemptId: `${plan.jobId}.save`,
          action: 'save',
          preconditions: { targetId: 'erp-page-1', url: `${plan.erpOrigin}/k3cloud/html5/index.aspx`, formInstanceId: 'form-1', formMode: 'new', billNo: null, receiptRowCount: plan.invoices.length, detailRowCount: 3 },
          expectedPostconditions: { formMode: 'modify', billNo: null, draftMark: plan.draft.mark },
          compatibility: plan.compatibility,
          erpAccount: TEST_ERP_ACCOUNT,
        });
        await channel.emit({ type: 'step', step: 'save', status: 'done' });
        await channel.emit({ type: 'step', step: 'draft_check', status: 'done' });
        const result: ResultEvent = { type: 'result', status: 'drafted', code: null, message: null, billNo: null, capture: null, draftId: '119946' };
        await channel.emit(result);
        return result;
      },
    });

    const scene = await scenario(server).at('project', {
      materials: ['m01', folioUpload, 'm03', rideUpload],
      stayTrio: 'answered',
    });

    // Only the 2 unrecognised materials hit L2 (clean m01 & m03 invoices never hit L2).
    expect(fake.requests).toHaveLength(2);
    const textReq = fake.requests.find((r) => r.model === 'fake-text-model');
    const visionReq = fake.requests.find((r) => r.model === 'fake-vision-model');
    expect(textReq).toBeDefined();
    expect(visionReq).toBeDefined();

    // Privacy & zero answer leakage: mobile masked; paired invoice totals/numbers absent from prompts.
    expect(textReq!.rawBody).not.toContain('13899998888');
    expect(textReq!.rawBody).not.toContain('3640.00');
    expect(textReq!.rawBody).not.toContain('26312000000101557402');
    expect(visionReq!.rawBody).not.toContain('3640.00');
    expect(visionReq!.rawBody).not.toContain('26312000000098127734');

    const snapshot = scene.reached;
    const hotelInvoice = byFileName(snapshot, sample('m01').name);
    const folio = byFileName(snapshot, folioUpload.name);
    const itinerary = byFileName(snapshot, rideUpload.name);

    // Every model:* field is fact_correctable (even on PDF text-layer itinerary); L1 PDF invoice remains fact_locked.
    expect(hotelInvoice.fields.every((f) => f.editClass === 'fact_locked')).toBe(true);
    expect(itinerary.mediaType).toBe('pdf');
    expect(itinerary.fields.length).toBeGreaterThan(0);
    expect(itinerary.fields.every((f) => f.source === 'model:text/fake-text-model' && f.editClass === 'fact_correctable')).toBe(true);
    expect(folio.fields.every((f) => f.source === 'model:vision/fake-vision-model' && f.editClass === 'fact_correctable')).toBe(true);

    // L3 check on hotel_folio edit: checkOut < checkIn MUST be refused!
    expect(await scene.refused('answer-pending', { itemId: `edit.${folio.materialId}.checkOut`, answer: { value: '2026-08-08' } })).toEqual({
      status: 400,
      code: 'check_failed',
    });

    // Valid fact_correctable edits on both model:* hotel_folio and PDF model:* ride_itinerary segments!
    await scene.accept('answer-pending', { itemId: `edit.${folio.materialId}.checkIn`, answer: { value: '2026-08-10' } });
    const edited = await scene.accept('answer-pending', { itemId: `edit.${itinerary.materialId}.segments[0].origin`, answer: { value: '虹桥火车站T2' } });

    const stayLine = edited.lines.find((l) => l.category.code === 'accommodation');
    const rideLines = edited.lines.filter((l) => l.category.code === 'remote_city_transport');
    expect(stayLine).toMatchObject({ date: '2026-08-10', endDate: '2026-08-22', grossAmount: '3640.00' });
    expect(rideLines).toHaveLength(2);
    expect(rideLines[0]).toMatchObject({ origin: '虹桥火车站T2', destination: '漕河泾', grossAmount: '39.19' });

    // Confirm list, generate print sheet, and run ERP write to verify downstream plan consistency.
    const atReview = await scene.accept('submit-project-assignment', {
      purpose: '上海客户拜访',
      projects: Object.fromEntries(edited.lines.map((line) => [line.lineId, 'P-2307'])),
    });
    const atActions = await scene.accept('confirm-review', { digest: atReview.confirmation.digest });
    const withPrint = await scene.accept('generate-print-sheet');
    expect(withPrint.printSheet?.pages.length).toBeGreaterThanOrEqual(2);

    const done = await scene.run('start-erp-write');
    expect(done.stage).toBe('done');
    expect(atActions.stage).toBe('actions');
    // Only the 2 pure invoices enter ERP invoice import (never the L2 itinerary or folio).
    expect(captured.plan?.invoices.map((inv) => inv.fileName).sort()).toEqual([sample('m01').name, sample('m03').name].sort());
    expect(captured.preview?.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ date: '2026-08-10', endDate: '2026-08-22', totalAmount: '3640.00' }),
        expect.objectContaining({ date: '2026-06-15', origin: '虹桥火车站T2', destination: '漕河泾', totalAmount: '39.19' }),
        expect.objectContaining({ date: '2026-06-15', origin: '漕河泾', destination: '静安寺', totalAmount: '30.00' }),
      ]),
    );
  });

  it('blocks unconserved L2 行程单 and reversed-date L2 结账单 with clear 待确认项, and allows correcting reversed model dates', async () => {
    const badRidePdf = await makeBlankPdf('bad-ride');
    const badFolioPng = await makePhotoPng({ r: 230, g: 230, b: 230 });
    const rideUpload: Upload = { name: '金额不守恒行程单.pdf', bytes: badRidePdf, type: 'application/pdf' };
    const folioUpload: Upload = { name: '日期颠倒水单.png', bytes: badFolioPng, type: 'image/png' };

    const readers = routedReaders({
      [sha256(badRidePdf)]: linesDoc(['小众出行清单', '共2段 合计 69.19 元'], 'pdf'),
      [sha256(badFolioPng)]: linesDoc(['某某宾馆', '2026-08-22', '2026-08-09', '3640.00'], 'image'),
    });

    fake = await startFakeOpenAiServer((req) => {
      if (req.model === 'fake-text-model') {
        return {
          content: {
            kind: 'ride_itinerary',
            segmentCount: { value: '2', quote: '共2段' },
            itineraryTotal: { value: '69.19', quote: '合计 69.19 元' },
            segments: [
              { index: 1, date: { value: '2026-06-15', quote: '2026-06-15' }, origin: { value: 'A', quote: 'A' }, destination: { value: 'B', quote: 'B' }, amount: { value: '30.00', quote: '30.00' } },
              { index: 2, date: { value: '2026-06-15', quote: '2026-06-15' }, origin: { value: 'B', quote: 'B' }, destination: { value: 'C', quote: 'C' }, amount: { value: '20.00', quote: '20.00' } },
            ],
          },
        };
      }
      return {
        content: {
          kind: 'hotel_folio',
          checkIn: { value: '2026-08-22', quote: '2026-08-22' },
          checkOut: { value: '2026-08-09', quote: '2026-08-09' },
          folioTotal: { value: '3640.00', quote: '3640.00' },
        },
      };
    });

    server = await scenarioServer({ parser: inlineExecutor(LAYOUTS, readers, { llm: llmFor(fake) }) });
    const scene = await scenario(server).at('pending', { materials: ['m01', folioUpload, 'm03', rideUpload], stayTrio: 'open' });
    const snapshot = scene.reached;

    const ride = byFileName(snapshot, rideUpload.name);
    const folio = byFileName(snapshot, folioUpload.name);
    const rideItem = snapshot.pendingItems.find((i) => i.itemId === `validation_failure.${ride.materialId}.segment_total_mismatch`);
    const folioItem = snapshot.pendingItems.find((i) => i.itemId === `validation_failure.${folio.materialId}.dates_reversed`);

    expect(rideItem).toMatchObject({ status: 'open' });
    expect(rideItem?.why).not.toContain('票面事实不能修改');
    expect(folioItem).toMatchObject({ status: 'open' });
    expect(folioItem?.why).not.toContain('票面事实不能修改');
    // Unconserved itinerary forms zero transport lines; reversed folio is NOT paired with m01.
    expect(snapshot.lines.filter((l) => l.category.code !== 'accommodation')).toEqual([]);
    expect(snapshot.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({ referenceMaterialIds: [], endDate: null });
    expect(ride.linkedMaterialIds).toEqual([]);
    expect(folio.linkedMaterialIds).toEqual([]);

    // Correcting checkIn on the fact_correctable model:* folio resolves the reversed-date blocker and pairs it with m01!
    const repaired = await scene.accept('answer-pending', { itemId: `edit.${folio.materialId}.checkIn`, answer: { value: '2026-08-08' } });
    expect(repaired.pendingItems.find((i) => i.itemId === `validation_failure.${folio.materialId}.dates_reversed`)).toBeUndefined();
    expect(byFileName(repaired, folioUpload.name)).toMatchObject({ status: 'ok' });
    expect(repaired.lines.find((l) => l.category.code === 'accommodation')).toMatchObject({
      date: '2026-08-08',
      endDate: '2026-08-09',
      referenceMaterialIds: [folio.materialId],
    });
  });

  it('refuses L2 vat_invoice fabrication so non-invoices stay unrecognised with zero invoice occupancy, and degrades cleanly on L2 HTTP 500 to 手工补填', async () => {
    const nonInvoicePdf = await makeBlankPdf('non-invoice');
    const upload: Upload = { name: '收款收据.pdf', bytes: nonInvoicePdf, type: 'application/pdf' };
    const readers = routedReaders({
      [sha256(nonInvoicePdf)]: linesDoc(['收款收据', '金额 3640.00'], 'pdf'),
    });

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'vat_invoice',
        invoiceNumber: { value: '26312000000099999999', quote: '26312000000099999999' },
        issueDate: { value: '2026-08-22', quote: '2026-08-22' },
        invoiceType: { value: '普票', quote: '普票' },
        sellerName: { value: '某某公司', quote: '某某公司' },
        itemName: { value: '*住宿服务*住宿费', quote: '*住宿服务*住宿费' },
        netAmount: { value: '3433.96', quote: '3433.96' },
        taxAmount: { value: '206.04', quote: '206.04' },
        totalAmount: { value: '3640.00', quote: '3640.00' },
      },
    }));

    server = await scenarioServer({ parser: inlineExecutor(LAYOUTS, readers, { llm: llmFor(fake) }) });
    const scene1 = await scenario(server).at('pending', { materials: [upload] });
    const rejected = byFileName(scene1.reached, upload.name);
    expect(rejected).toMatchObject({ kind: null, status: 'pending' });
    expect(scene1.reached.pendingItems).toContainEqual(expect.objectContaining({ itemId: `unrecognised.${rejected.materialId}`, status: 'open' }));

    // Verify through public HTTP that the fabricated invoice number caused zero 发票占用: another account uploading
    // and manually filling an invoice with the exact same 20-digit number sees zero cross-task duplicate blockers!
    const client2 = await server.signIn('user2');
    fake.setHandler(() => ({ status: 500, json: { error: { message: 'boom' } } }));
    const scene2 = await scenario(server, client2).at('pending', { materials: ['m01', upload], stayTrio: 'open' });
    expect(scene2.reached.inventory.status).toBe('done');
    expect(scene2.reached.blockers).toEqual([]);

    // L2 HTTP 500 degraded cleanly to L1 unrecognised + 手工补填.
    const degraded = byFileName(scene2.reached, upload.name);
    expect(degraded.status).toBe('pending');
    const filledInvoice = await scene2.accept('answer-pending', {
      itemId: `unrecognised.${degraded.materialId}`,
      answer: {
        choice: 'manual_fill',
        kind: 'vat_invoice',
        invoiceNumber: '26312000000099999999',
        issueDate: '2026-08-22',
        invoiceType: '普票',
        sellerName: '某某酒店',
        itemName: '*住宿服务*住宿费',
        netAmount: '3433.96',
        taxAmount: '206.04',
        totalAmount: '3640.00',
      },
    });
    expect(filledInvoice.blockers).toEqual([]);
    expect(byFileName(filledInvoice, upload.name)).toMatchObject({ kind: 'vat_invoice' });
    expect(byFileName(filledInvoice, upload.name).fields.find((f) => f.key === 'invoiceNumber')?.value).toBe('26312000000099999999');
  });

  it('wires llmConfig through app -> workerExecutor -> worker_thread for real text-layer PDF fallback and supports segment city editing when city is omitted', async () => {
    const ridePdfBytes = await makeBlankPdf('LongTailTrip Tel 13911112222 Total 69.19');
    const rideUpload: Upload = { name: '无城市行程单.pdf', bytes: ridePdfBytes, type: 'application/pdf' };

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'ride_itinerary',
        carrierLabel: { value: '顺风专车', quote: 'LongTailTrip' },
        segmentCount: { value: '1', quote: '1' },
        itineraryTotal: { value: '69.19', quote: 'Total 69.19' },
        segments: [
          {
            index: 1,
            date: { value: '2026-06-15', quote: '2026-06-15' },
            city: null,
            origin: { value: '虹桥枢纽', quote: '虹桥枢纽' },
            destination: { value: '外滩', quote: '外滩' },
            amount: { value: '69.19', quote: '69.19' },
          },
        ],
      },
    }));

    // Uses the real workerExecutor wired by createApp({ llmConfig }) — no custom parser injected!
    const realServer = await createTestServer({ llmConfig: llmFor(fake) });
    try {
      const client = await realServer.signIn();
      const http = api(() => client);
      const { task } = await http.createTask('杭州');
      const uploaded = await http.upload(task.taskId, [sample('m03'), rideUpload]);
      await http.accepted(await http.act(uploaded, 'start-inventory'));

      let settled = await http.current(task.taskId);
      const deadline = Date.now() + 15_000;
      while (settled.inventory.status === 'running') {
        if (Date.now() > deadline) throw new Error('worker inventory timed out');
        await new Promise((resolve) => setTimeout(resolve, 25));
        settled = await http.current(task.taskId);
      }

      // Worker routed only the unrecognised text-layer PDF to text_model, masking 13911112222.
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]?.model).toBe('fake-text-model');
      expect(fake.requests[0]?.rawBody).not.toContain('13911112222');

      // Omitted city leaves invoice pending on category_city_missing (no home-city substitution or landmark guessing).
      const invoice = byFileName(settled, sample('m03').name);
      const itinerary = byFileName(settled, rideUpload.name);
      expect(itinerary).toMatchObject({ kind: 'ride_itinerary', layout: 'llm_fallback', status: 'ok' });
      expect(settled.pendingItems).toContainEqual(expect.objectContaining({ itemId: `category_city_missing.${invoice.materialId}`, status: 'open' }));

      // Employee edits fact_correctable segments[0].city -> resolves city & forms remote_city_transport line!
      const withCity = await http.accepted(
        await http.act(settled, 'answer-pending', { itemId: `edit.${itinerary.materialId}.segments[0].city`, answer: { value: '上海市' } }),
      );
      expect(withCity.stage).toBe('project');
      expect(withCity.lines).toHaveLength(1);
      expect(withCity.lines[0]).toMatchObject({ city: '上海市', category: { code: 'remote_city_transport' }, grossAmount: '69.19' });
    } finally {
      await realServer.close();
    }
  });
});
