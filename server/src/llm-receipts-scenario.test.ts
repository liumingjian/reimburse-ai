import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { normalise, type ParseDoc, type TextObservation } from './parse/doc';
import { inlineExecutor } from './parse/executor';
import { LAYOUTS } from './parse/layouts';
import type { LlmConfig } from './parse/llm-config';
import { pdfDoc } from './parse/pdf';
import type { DocReaders } from './parse/readers';
import { startFakeOpenAiServer, type FakeOpenAiServer } from './parse/testing/fake-openai';
import { caseDoc } from './parse/testing/snapshot-cases';
import { api, byFileName, sample, type Upload } from './test/api';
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

async function makePhotoPng(rgb: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({
    create: { width: 180, height: 240, channels: 3, background: rgb },
  })
    .png()
    .toBuffer();
}

async function makeScannedPdf(tag: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(tag);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 600]);
  page.drawText(tag, { x: 40, y: 540, size: 12, font });
  return Buffer.from(await pdf.save());
}

function linesDoc(
  lines: string[],
  options: { mediaType?: 'pdf' | 'image'; scanned?: boolean; codes?: string[]; scores?: Record<number, number> } = {},
): ParseDoc {
  const observations: TextObservation[] = lines.map((text, index) => ({
    id: `p1.${index + 1}`,
    page: 1,
    x: 36,
    y: 740 - index * 28,
    width: 300,
    height: 14,
    text: normalise(text),
    raw: text,
    ...(options.scores?.[index] !== undefined ? { score: options.scores[index] } : {}),
  }));
  return {
    mediaType: options.mediaType ?? 'image',
    pageCount: 1,
    observations,
    codes: options.codes ?? [],
    ...(options.scanned ? { scanned: true } : {}),
  };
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

describe('L2 模型兜底 public HTTP scenarios for photographed receipts and anchored 全电发票 repair (#483)', () => {
  it('rescues a photographed 餐饮小票 for exact-cent dining pairing, blocks mismatched cents, and allows fact_correctable correction', async () => {
    const matchingPng = await makePhotoPng({ r: 241, g: 240, b: 238 });
    const mismatchPng = await makePhotoPng({ r: 235, g: 235, b: 232 });
    const matchingUpload: Upload = { name: '餐饮小票照片.png', bytes: matchingPng, type: 'image/png' };
    const mismatchUpload: Upload = { name: '金额偏差小票.png', bytes: mismatchPng, type: 'image/png' };

    const readers = routedReaders({
      [sha256(matchingPng)]: linesDoc(['小河餐厅 堂食清单', '实收 240.00']),
      [sha256(mismatchPng)]: linesDoc(['小河餐厅 模糊小票', '实收 239.00']),
    });

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'dining_receipt',
        merchantName: { value: '小河餐厅', quote: '小河餐厅' },
        receiptDate: { value: '2026-08-14', quote: '2026-08-14' },
        paidAmount: { value: '240.00', quote: '实收 240.00' },
      },
    }));

    server = await scenarioServer({ parser: inlineExecutor(LAYOUTS, readers, { llm: llmFor(fake) }) });

    // 1. Exact-cent match against m11 (240.00 dining invoice) pairs automatically and advances straight to project.
    const matchedScene = await scenario(server).at('project', { materials: ['m11', matchingUpload] });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.model).toBe('fake-vision-model');
    // Zero paired-invoice leakage into the L2 vision prompt.
    expect(fake.requests[0]?.rawBody).not.toContain('26312000000103317790');
    expect(fake.requests[0]?.rawBody).not.toContain('240.00');

    const invoice = byFileName(matchedScene.reached, sample('m11').name);
    const receipt = byFileName(matchedScene.reached, matchingUpload.name);
    expect(receipt).toMatchObject({ kind: 'dining_receipt', role: 'reference', status: 'ok', linkedMaterialIds: [invoice.materialId] });
    expect(receipt.fields.every((f) => f.source === 'model:vision/fake-vision-model' && f.editClass === 'fact_correctable')).toBe(true);
    expect(matchedScene.reached.lines).toContainEqual(
      expect.objectContaining({
        category: { code: 'hospitality', label: '招待费' },
        grossAmount: '240.00',
        referenceMaterialIds: [receipt.materialId],
      }),
    );

    // Void (任务作废) task 1 so m11's 发票占用 is released before testing mismatch in a second task.
    const voidRes = await matchedScene.client.request(`/api/tasks/${matchedScene.reached.task.taskId}/abandon`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(voidRes.status).toBe(200);

    // 2. When VLM reads 239.00 instead of 240.00, exact-cent pairing refuses; editing fact_correctable paidAmount fixes it.
    const client2 = await server.signIn('user2');
    fake.setHandler(() => ({
      content: {
        kind: 'dining_receipt',
        merchantName: { value: '小河餐厅', quote: '小河餐厅' },
        paidAmount: { value: '239.00', quote: '实收 239.00' },
      },
    }));
    const mismatchScene = await scenario(server, client2).at('pending', { materials: ['m11', mismatchUpload] });
    const badReceipt = byFileName(mismatchScene.reached, mismatchUpload.name);
    expect(badReceipt.linkedMaterialIds).toEqual([]);
    expect(mismatchScene.reached.pendingItems).toContainEqual(
      expect.objectContaining({ itemId: expect.stringMatching(/^dining_amount_mismatch\./), status: 'open' }),
    );

    const fixed = await mismatchScene.accept('answer-pending', {
      itemId: `edit.${badReceipt.materialId}.paidAmount`,
      answer: { value: '240.00' },
    });
    expect(fixed.stage).toBe('project');
    expect(byFileName(fixed, mismatchUpload.name)).toMatchObject({ status: 'ok', linkedMaterialIds: [byFileName(fixed, sample('m11').name).materialId] });
  });

  it('assigns a rescued photographed 支付截图 to its hotel stay by date, settles the stay trio, and refuses refund screenshots', async () => {
    const payPng = await makePhotoPng({ r: 220, g: 240, b: 230 });
    const refundPng = await makePhotoPng({ r: 245, g: 220, b: 220 });
    const payUpload: Upload = { name: '银行付款截图.png', bytes: payPng, type: 'image/png' };
    const refundUpload: Upload = { name: '退款到账截图.png', bytes: refundPng, type: 'image/png' };

    const readers = routedReaders({
      [sha256(payPng)]: linesDoc(['招行电子回单', '已扣款 -3640.00', '2026-08-09 14:20:05']),
      [sha256(refundPng)]: linesDoc(['退款成功', '+3640.00', '2026-08-10 09:00:00']),
    });

    fake = await startFakeOpenAiServer();
    fake.enqueue(
      {
        content: {
          kind: 'payment_screenshot',
          isRefund: false,
          amount: { value: '-3640.00', quote: '已扣款 -3640.00' },
          payDate: { value: '2026-08-09', quote: '2026-08-09 14:20:05' },
          payTime: { value: '14:20:05', quote: '2026-08-09 14:20:05' },
          payee: { value: '上海全季酒店', quote: '上海全季酒店' },
          transactionNumber: { value: '4200000000202608090000000001', quote: '4200000000202608090000000001' },
        },
      },
      {
        content: {
          kind: 'payment_screenshot',
          isRefund: true,
          amount: { value: '+3640.00', quote: '+3640.00' },
          payDate: { value: '2026-08-10', quote: '2026-08-10' },
        },
      },
    );

    server = await scenarioServer({ parser: inlineExecutor(LAYOUTS, readers, { llm: llmFor(fake) }) });
    const scene = await scenario(server).at('pending', { materials: ['m01', 'm02', payUpload, refundUpload], stayTrio: 'open' });

    const hotelInv = byFileName(scene.reached, sample('m01').name);
    const payShot = byFileName(scene.reached, payUpload.name);
    const refundShot = byFileName(scene.reached, refundUpload.name);

    // Rescued payment screenshot is fact_correctable, linked to m01 by date, and satisfies stay trio payment requirement.
    expect(payShot).toMatchObject({ kind: 'payment_screenshot', status: 'ok', linkedMaterialIds: [hotelInv.materialId] });
    expect(payShot.fields.every((f) => f.source === 'model:vision/fake-vision-model' && f.editClass === 'fact_correctable')).toBe(true);
    expect(payShot.payment?.invoiceId).toBe(hotelInv.materialId);
    expect(scene.reached.pendingItems.filter((i) => i.itemId.startsWith('stay_') && i.status === 'open')).toEqual([]);

    // Refund screenshot stayed unrecognised and was never attached to the stay.
    expect(refundShot).toMatchObject({ kind: null, status: 'pending', linkedMaterialIds: [] });
    expect(scene.reached.pendingItems).toContainEqual(expect.objectContaining({ itemId: `unrecognised.${refundShot.materialId}`, status: 'open' }));

    // Invalid payTime edit refused by KINDS.payment_screenshot.check; valid payee edit accepted.
    expect(await scene.refused('answer-pending', { itemId: `edit.${payShot.materialId}.payTime`, answer: { value: '2点' } })).toEqual({
      status: 400,
      code: 'check_failed',
    });
    await scene.accept('answer-pending', { itemId: `edit.${payShot.materialId}.payee`, answer: { value: '全季酒店（漕河泾店）' } });

    // Excluding the unrecognised refund advances the task cleanly to project.
    const ready = await scene.accept('answer-pending', { itemId: `unrecognised.${refundShot.materialId}`, answer: { choice: 'exclude' } });
    expect(ready.stage).toBe('project');
  });

  it('rescues photographed 出租车车费发票 with cityOfInvoiceCode derivation, fact_correctable edits, and vat-legacy 发票占用', async () => {
    const shanghaiPng = await makePhotoPng({ r: 210, g: 225, b: 245 });
    const provincePng = await makePhotoPng({ r: 215, g: 230, b: 220 });
    const shanghaiUpload: Upload = { name: '上海出租车.png', bytes: shanghaiPng, type: 'image/png' };
    const provinceUpload: Upload = { name: '浙江出租车.png', bytes: provincePng, type: 'image/png' };

    const readers = routedReaders({
      [sha256(shanghaiPng)]: linesDoc(['出租车凭条1']),
      [sha256(provincePng)]: linesDoc(['出租车凭条2']),
    });

    fake = await startFakeOpenAiServer();
    fake.enqueue(
      {
        content: {
          kind: 'taxi_receipt',
          invoiceCode: { value: '131002325021', quote: '131002325021' },
          invoiceNumber: { value: '04213377', quote: '04213377' },
          travelDate: { value: '26-08-15', quote: '26-08-15' },
          totalAmount: { value: '32.00', quote: '32.00' },
          city: null,
        },
      },
      {
        content: {
          kind: 'taxi_receipt',
          invoiceCode: { value: '133002325021', quote: '133002325021' },
          invoiceNumber: { value: '04219999', quote: '04219999' },
          travelDate: { value: '2026-08-16', quote: '2026-08-16' },
          totalAmount: { value: '45.00', quote: '45.00' },
          city: null,
        },
      },
    );

    server = await scenarioServer({ parser: inlineExecutor(LAYOUTS, readers, { llm: llmFor(fake) }) });
    const scene = await scenario(server).at('pending', { materials: [shanghaiUpload, provinceUpload] });

    const shanghaiTaxi = byFileName(scene.reached, shanghaiUpload.name);
    const provinceTaxi = byFileName(scene.reached, provinceUpload.name);

    expect(shanghaiTaxi).toMatchObject({ kind: 'taxi_receipt', role: 'primary_voucher', status: 'ok' });
    expect(shanghaiTaxi.fields.every((f) => f.source === 'model:vision/fake-vision-model' && f.editClass === 'fact_correctable')).toBe(true);
    expect(shanghaiTaxi.fields.find((f) => f.key === 'city')).toMatchObject({ value: '上海', evidence: 'derived' });
    // Home city is 杭州 -> Shanghai taxi becomes remote_city_transport.
    expect(scene.reached.lines).toContainEqual(
      expect.objectContaining({ category: { code: 'remote_city_transport', label: '外地市内交通' }, date: '2026-08-15', grossAmount: '32.00', city: '上海' }),
    );

    // Province-code taxi has no city -> blocks on category_city_missing; editing fact_correctable city to 杭州 resolves it!
    expect(scene.reached.pendingItems).toContainEqual(
      expect.objectContaining({ itemId: `category_city_missing.${provinceTaxi.materialId}`, status: 'open' }),
    );
    expect(await scene.refused('answer-pending', { itemId: `edit.${shanghaiTaxi.materialId}.invoiceNumber`, answer: { value: '123' } })).toEqual({
      status: 400,
      code: 'check_failed',
    });

    const withCity = await scene.accept('answer-pending', { itemId: `edit.${provinceTaxi.materialId}.city`, answer: { value: '杭州' } });
    expect(withCity.stage).toBe('project');
    expect(withCity.lines).toContainEqual(
      expect.objectContaining({ category: { code: 'local_city_transport', label: '本地市内交通' }, date: '2026-08-16', grossAmount: '45.00', city: '杭州' }),
    );

    // Cross-task 发票占用 on vat-legacy:131002325021:04213377 blocks a second account uploading the same taxi receipt!
    const client2 = await server.signIn('user2');
    fake.setHandler(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '131002325021', quote: '131002325021' },
        invoiceNumber: { value: '04213377', quote: '04213377' },
        travelDate: { value: '2026-08-15', quote: '2026-08-15' },
        totalAmount: { value: '32.00', quote: '32.00' },
      },
    }));
    const http2 = api(() => client2);
    const created2 = await http2.createTask('杭州');
    const uploaded2 = await http2.upload(created2.task.taskId, [shanghaiUpload]);
    await http2.accepted(await http2.act(uploaded2, 'start-inventory'));
    const dupSnapshot = await http2.settled(created2.task.taskId);
    expect(dupSnapshot.blockers.some((b) => b.kind === 'duplicate_across_tasks')).toBe(true);
  });

  it('repairs anchored photo & QR-anchored scanned 全电发票, enforces fact_correctable conservation edits, and holds einvoice-20 发票占用', async () => {
    const hotelPhotoPng = await makePhotoPng({ r: 245, g: 240, b: 235 });
    const diningScanPdf = await makeScannedPdf('scanned-dining-invoice');
    const brokenPhotoPng = await makePhotoPng({ r: 230, g: 225, b: 240 });

    const hotelPhotoUpload: Upload = { name: '全季酒店发票照片.png', bytes: hotelPhotoPng, type: 'image/png' };
    const diningScanUpload: Upload = { name: '扫描餐饮发票.pdf', bytes: diningScanPdf, type: 'application/pdf' };
    const brokenPhotoUpload: Upload = { name: '不守恒照片发票.png', bytes: brokenPhotoPng, type: 'image/png' };

    const m01Doc = caseDoc('fixture-m01-hotel-invoice');
    const unconservedPhotoDoc: ParseDoc = {
      ...m01Doc,
      mediaType: 'image',
      observations: m01Doc.observations.map((o) => (o.text.includes('3640.00') ? { ...o, text: o.text.replace('3640.00', '3640.01'), raw: o.raw.replace('3640.00', '3640.01') } : o)),
    };
    const qrDiningScanDoc = linesDoc(['模糊扫描件'], {
      mediaType: 'image',
      scanned: true,
      codes: ['01,32,,26312000000103317790,240.00,20260814,,E5F6A7B8'],
    });
    const brokenL1PhotoDoc: ParseDoc = {
      ...m01Doc,
      mediaType: 'image',
      observations: m01Doc.observations.filter((o) => !o.text.includes('3640.00')),
    };

    const readers = routedReaders({
      [sha256(hotelPhotoPng)]: unconservedPhotoDoc,
      [sha256(diningScanPdf)]: qrDiningScanDoc,
      [sha256(brokenPhotoPng)]: brokenL1PhotoDoc,
    });

    // Scanned PDFs render as data:image/png;base64,... while photos prepare as data:image/jpeg;base64,...
    fake = await startFakeOpenAiServer((req) => {
      const userMsg = req.messages.find((m) => m.role === 'user');
      const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
      const imgUrl = parts.find((p) => p.type === 'image_url')?.image_url.url ?? '';
      if (imgUrl.startsWith('data:image/png;')) {
        return {
          content: {
            kind: 'vat_invoice',
            invoiceNumber: { value: '26312000000103317790', quote: '26312000000103317790' },
            issueDate: { value: '2026-08-14', quote: '2026年08月14日' },
            invoiceType: { value: '普票', quote: '普通发票' },
            sellerName: { value: '上海某某餐饮有限公司', quote: '上海某某餐饮有限公司' },
            itemName: { value: '*餐饮服务*餐费', quote: '*餐饮服务*餐费' },
            netAmount: { value: '226.42', quote: '226.42' },
            taxAmount: { value: '13.58', quote: '13.58' },
            totalAmount: { value: '240.00', quote: '240.00' },
          },
        };
      }
      return {
        content: {
          kind: 'vat_invoice',
          invoiceNumber: { value: '26312000000098127734', quote: '26312000000098127734' },
          issueDate: { value: '2026-08-22', quote: '2026年08月22日' },
          invoiceType: { value: '专票', quote: '增值税专用发票' },
          buyerName: { value: '某某科技（上海）有限公司', quote: '某某科技（上海）有限公司' },
          sellerName: { value: '上海全季酒店管理有限公司', quote: '上海全季酒店管理有限公司' },
          itemName: { value: '*住宿服务*住宿费', quote: '*住宿服务*住宿费' },
          netAmount: { value: '3433.96', quote: '3433.96' },
          taxAmount: { value: '206.04', quote: '206.04' },
          totalAmount: { value: '3640.00', quote: '3640.00' },
        },
      };
    });

    server = await scenarioServer({ parser: inlineExecutor(LAYOUTS, readers, { llm: llmFor(fake) }) });

    // 1. Both L1-anchored photo and QR-anchored scanned PDF repair cleanly, pair with m02 & m13, and stay fact_correctable.
    const scene = await scenario(server).at('project', {
      materials: [hotelPhotoUpload, 'm02', diningScanUpload, 'm13'],
      stayTrio: 'answered',
    });

    const hotelPhoto = byFileName(scene.reached, hotelPhotoUpload.name);
    const diningScan = byFileName(scene.reached, diningScanUpload.name);
    expect(hotelPhoto).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice', status: 'ok' });
    expect(hotelPhoto.fields.every((f) => f.source === 'model:vision/fake-vision-model' && f.editClass === 'fact_correctable')).toBe(true);
    expect(diningScan).toMatchObject({ kind: 'vat_invoice', layout: 'llm_fallback', mediaType: 'pdf', status: 'ok' });
    expect(diningScan.fields.filter((f) => f.source.startsWith('model:')).every((f) => f.editClass === 'fact_correctable')).toBe(true);
    expect(diningScan.checkText).toContain('二维码核对一致');
    expect(scene.reached.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: { code: 'accommodation', label: '住宿' }, date: '2026-08-09', endDate: '2026-08-22', grossAmount: '3640.00' }),
        expect.objectContaining({ category: { code: 'hospitality', label: '招待费' }, grossAmount: '240.00' }),
      ]),
    );

    // Non-conserving edit on fact_correctable vat_invoice is refused by KINDS.vat_invoice.check (never back-calculated).
    expect(await scene.refused('answer-pending', { itemId: `edit.${hotelPhoto.materialId}.netAmount`, answer: { value: '3433.00' } })).toEqual({
      status: 400,
      code: 'check_failed',
    });

    // Cross-task 发票占用: second account uploading clean m01 PDF with the same 20-digit number is blocked by occupancy!
    const client2 = await server.signIn('user2');
    const http2 = api(() => client2);
    const created2 = await http2.createTask('杭州');
    const uploaded2 = await http2.upload(created2.task.taskId, [sample('m01')]);
    await http2.accepted(await http2.act(uploaded2, 'start-inventory'));
    const occupiedSnapshot = await http2.settled(created2.task.taskId);
    expect(occupiedSnapshot.blockers.some((b) => b.kind === 'duplicate_across_tasks')).toBe(true);

    // 2. When L2 itself returns unconserved amounts on an anchored photo vat_invoice, validation_failure blocks until corrected.
    const client3 = await server.signIn('user3');
    fake.setHandler(() => ({
      content: {
        kind: 'vat_invoice',
        invoiceNumber: { value: '26312000000099887766', quote: '26312000000099887766' },
        issueDate: { value: '2026-08-22', quote: '2026年08月22日' },
        invoiceType: { value: '专票', quote: '专票' },
        sellerName: { value: '上海全季酒店管理有限公司', quote: '上海全季酒店管理有限公司' },
        itemName: { value: '*住宿服务*住宿费', quote: '*住宿服务*住宿费' },
        netAmount: { value: '3433.90', quote: '3433.90' },
        taxAmount: { value: '206.04', quote: '206.04' },
        totalAmount: { value: '3640.00', quote: '3640.00' },
      },
    }));
    const badScene = await scenario(server, client3).at('pending', { materials: [brokenPhotoUpload], stayTrio: 'open' });
    const badInv = byFileName(badScene.reached, brokenPhotoUpload.name);
    expect(badScene.reached.pendingItems).toContainEqual(
      expect.objectContaining({ itemId: `validation_failure.${badInv.materialId}.total_not_conserved`, status: 'open' }),
    );
    // Correcting netAmount to 3433.96 restores exact-cent conservation and clears the validation_failure blocker!
    const fixedInv = await badScene.accept('answer-pending', {
      itemId: `edit.${badInv.materialId}.netAmount`,
      answer: { value: '3433.96' },
    });
    expect(fixedInv.pendingItems.find((i) => i.itemId === `validation_failure.${badInv.materialId}.total_not_conserved`)).toBeUndefined();
    expect(fixedInv.lines).toContainEqual(expect.objectContaining({ netAmount: '3433.96', taxAmount: '206.04', grossAmount: '3640.00' }));
  });

  it('refuses unanchored photo vat_invoice and rail_ticket fabrication with zero 发票占用', async () => {
    const receiptPng = await makePhotoPng({ r: 240, g: 235, b: 225 });
    const slipPng = await makePhotoPng({ r: 225, g: 235, b: 240 });
    const receiptUpload: Upload = { name: '无二维码收据照片.png', bytes: receiptPng, type: 'image/png' };
    const slipUpload: Upload = { name: '普通车票照片.png', bytes: slipPng, type: 'image/png' };

    const readers = routedReaders({
      [sha256(receiptPng)]: linesDoc(['普通收款收据', '金额 3640.00']),
      [sha256(slipPng)]: linesDoc(['某景点车票', '553.00']),
    });

    fake = await startFakeOpenAiServer();
    fake.enqueue(
      {
        content: {
          kind: 'vat_invoice',
          invoiceNumber: { value: '26312000000088888888', quote: '26312000000088888888' },
          issueDate: { value: '2026-08-22', quote: '2026-08-22' },
          invoiceType: { value: '普票', quote: '普票' },
          sellerName: { value: '某公司', quote: '某公司' },
          itemName: { value: '*住宿服务*住宿费', quote: '*住宿服务*住宿费' },
          netAmount: { value: '3433.96', quote: '3433.96' },
          taxAmount: { value: '206.04', quote: '206.04' },
          totalAmount: { value: '3640.00', quote: '3640.00' },
        },
      },
      {
        content: {
          kind: 'rail_ticket',
          invoiceNumber: { value: '26312000000077777777', quote: '26312000000077777777' },
          issueDate: { value: '2026-08-22', quote: '2026-08-22' },
          trainNumber: { value: 'G10', quote: 'G10' },
          departStation: { value: '上海虹桥', quote: '上海虹桥' },
          arriveStation: { value: '北京南', quote: '北京南' },
          travelDate: { value: '2026-08-22', quote: '2026-08-22' },
          totalAmount: { value: '553.00', quote: '553.00' },
        },
      },
    );

    server = await scenarioServer({ parser: inlineExecutor(LAYOUTS, readers, { llm: llmFor(fake) }) });
    const scene1 = await scenario(server).at('pending', { materials: [receiptUpload, slipUpload] });

    const r1 = byFileName(scene1.reached, receiptUpload.name);
    const r2 = byFileName(scene1.reached, slipUpload.name);
    expect(r1).toMatchObject({ kind: null, status: 'pending' });
    expect(r2).toMatchObject({ kind: null, status: 'pending' });
    expect(scene1.reached.lines).toEqual([]);
    expect(scene1.reached.pendingItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ itemId: `unrecognised.${r1.materialId}`, status: 'open' }),
        expect.objectContaining({ itemId: `unrecognised.${r2.materialId}`, status: 'open' }),
      ]),
    );

    // Zero 发票占用 caused by refused fabrication: another account manually filling 26312000000088888888 has no blockers.
    const client2 = await server.signIn('user2');
    fake.setHandler(() => ({ content: { kind: 'unknown' } }));
    const scene2 = await scenario(server, client2).at('pending', { materials: [receiptUpload] });
    const target = byFileName(scene2.reached, receiptUpload.name);
    const filled = await scene2.accept('answer-pending', {
      itemId: `unrecognised.${target.materialId}`,
      answer: {
        choice: 'manual_fill',
        kind: 'vat_invoice',
        invoiceNumber: '26312000000088888888',
        issueDate: '2026-08-22',
        invoiceType: '普票',
        sellerName: '某某酒店',
        itemName: '*住宿服务*住宿费',
        netAmount: '3433.96',
        taxAmount: '206.04',
        totalAmount: '3640.00',
      },
    });
    expect(filled.blockers).toEqual([]);
  });
});
