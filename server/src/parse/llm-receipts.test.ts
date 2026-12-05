import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { KINDS } from '../kind-policy';
import { normalise, type ParseDoc, type TextObservation } from './doc';
import { factsOf } from './facts';
import { LAYOUTS } from './layouts';
import { QR_SOURCE } from './layouts/einvoice';
import { LLM_PROMPT_VERSION, type LlmConfig } from './llm-config';
import { parseMaterial, type ParseInput } from './material';
import type { DocReaders } from './readers';
import { startFakeOpenAiServer, type FakeOpenAiServer } from './testing/fake-openai';
import { caseDoc } from './testing/snapshot-cases';

let fake: FakeOpenAiServer | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

async function makeSyntheticPng(): Promise<Uint8Array> {
  const buf = await sharp({
    create: { width: 120, height: 160, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .png()
    .toBuffer();
  return new Uint8Array(buf);
}

function llmFor(server: FakeOpenAiServer, overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    baseUrl: server.baseUrl,
    apiKey: 'sk-test',
    textModel: 'qwen-plus',
    visionModel: 'qwen-vl-max',
    timeoutMs: 5_000,
    concurrency: 3,
    ...overrides,
  };
}

function readersFor(doc: ParseDoc): DocReaders {
  return {
    pdf: async () => doc,
    image: async () => doc,
  };
}

function photoInput(fileName: string, bytes: Uint8Array): ParseInput {
  return { materialId: 'm-photo', fileName, mime: 'image/png', bytes };
}

function linesDoc(
  lines: string[],
  options: { mediaType?: 'pdf' | 'image'; scanned?: boolean; scores?: Record<number, number>; codes?: string[] } = {},
): ParseDoc {
  const mediaType = options.mediaType ?? 'image';
  const observations: TextObservation[] = lines.map((text, index) => ({
    id: `p1.${index + 1}`,
    page: 1,
    x: 40,
    y: 760 - index * 32,
    width: 320,
    height: 16,
    text: normalise(text),
    raw: text,
    ...(options.scores?.[index] !== undefined ? { score: options.scores[index] } : {}),
  }));
  return {
    mediaType,
    pageCount: 1,
    observations,
    codes: options.codes ?? [],
    ...(options.scanned ? { scanned: true } : {}),
  };
}

describe('L2 vision-model fallback for photographed 餐饮小票 (dining_receipt)', () => {
  it('rescues an unrecognised photographed 餐饮小票 via vision_model with verbatim quotes and exact-cent formatting', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    // Unusual merchant title & layout misses dining_receipt/labelled L1 anchors.
    const unrecognisedDiningPhoto = linesDoc(['老张川菜馆 堂食结账单', '时间 2026-08-18 19:20', '菜品总计 300', '会员立减 60', '微信收款 240']);

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'dining_receipt',
        merchantName: { value: '老张川菜馆', quote: '老张川菜馆' },
        receiptDate: { value: '2026-08-18', quote: '时间 2026-08-18 19:20' },
        receiptTime: { value: '19:20:00', quote: '时间 2026-08-18 19:20' },
        originalTotal: { value: '300.00', quote: '菜品总计 300' },
        discount: { value: '-60.00', quote: '会员立减 -60.00' },
        paidAmount: { value: '¥240.00', quote: '微信收款 240.00' },
      },
    }));

    const outcome = await parseMaterial(photoInput('dining-photo.png', png), readersFor(unrecognisedDiningPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.model).toBe('qwen-vl-max');
    expect(outcome).toMatchObject({
      outcome: 'recognised',
      kind: 'dining_receipt',
      layout: 'llm_fallback',
      tier: 'l2',
      ocrBacked: true,
      parserVersion: LLM_PROMPT_VERSION,
      kindLabel: '餐饮小票',
      missing: [],
      findings: [],
    });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    expect(outcome.candidates.every((c) => c.source === 'model:vision/qwen-vl-max')).toBe(true);
    const facts = factsOf(outcome);
    expect(facts.values).toEqual({
      merchantName: '老张川菜馆',
      receiptDate: '2026-08-18',
      receiptTime: '19:20:00',
      originalTotal: '300.00',
      discount: '60.00',
      paidAmount: '240.00',
    });
    expect(facts.origins['paidAmount']).toBe('model');
  });

  it('escalates L1 dining_receipt on missing required paidAmount or low OCR score (< 0.90) and replaces broken L1 reads', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];

    // Trigger 2: L1 recognises dining_receipt/labelled, but paidAmount is unreadable -> missing: ['paidAmount'].
    const missingPaidDoc = linesDoc(['餐饮小票', '商户：小河餐厅', '实付金额：模糊']);
    // Trigger 4: L1 recognises dining_receipt/labelled cleanly, but paidAmount OCR score is 0.78 (< 0.90) and misread as 248.00.
    const lowOcrPaidDoc = linesDoc(['餐饮小票', '商户：小河餐厅', '实付金额：248.00'], { scores: { 0: 0.98, 1: 0.95, 2: 0.78 } });

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'dining_receipt',
        merchantName: { value: '小河餐厅', quote: '商户：小河餐厅' },
        receiptDate: { value: '2026-08-18', quote: '2026-08-18' },
        paidAmount: { value: '240.00', quote: '实付金额：240.00' },
      },
    }));

    const rescuedMissing = await parseMaterial(photoInput('missing-paid.png', png), readersFor(missingPaidDoc), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(rescuedMissing).toMatchObject({ outcome: 'recognised', kind: 'dining_receipt', layout: 'labelled', tier: 'l2', ocrBacked: true, missing: [] });

    const rescuedLowOcr = await parseMaterial(photoInput('low-ocr-paid.png', png), readersFor(lowOcrPaidDoc), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(rescuedLowOcr).toMatchObject({ outcome: 'recognised', kind: 'dining_receipt', layout: 'labelled', tier: 'l2', ocrBacked: true, missing: [] });
    if (rescuedLowOcr.outcome !== 'recognised') throw new Error('expected recognised');
    expect(factsOf(rescuedLowOcr).values['paidAmount']).toBe('240.00');
    expect(factsOf(rescuedLowOcr).sources['paidAmount']).toBe('model:vision/qwen-vl-max');
    expect(fake.requests).toHaveLength(2);
  });

  it('enforces 宁缺毋猜, verbatim quotes, valid dates, and zero back-calculation on photographed 餐饮小票', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const blurryPhoto = linesDoc(['模糊餐饮单据']);

    // Blurry paidAmount left null even though originalTotal and discount are present -> MUST NOT back-calculate paidAmount!
    // Invalid date 2026-02-30 and empty quote on receiptTime MUST be dropped.
    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'dining_receipt',
        merchantName: { value: '海鲜排档', quote: '海鲜排档' },
        receiptDate: { value: '2026-02-30', quote: '2026-02-30' },
        receiptTime: { value: '18:30', quote: '' },
        originalTotal: { value: '300.00', quote: '原价 300.00' },
        discount: { value: '60.00', quote: '优惠 60.00' },
        paidAmount: null,
      },
    }));

    const outcome = await parseMaterial(photoInput('blurry-dining.png', png), readersFor(blurryPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(outcome).toMatchObject({
      outcome: 'recognised',
      kind: 'dining_receipt',
      tier: 'l2',
      missing: ['paidAmount'],
      findings: [],
    });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    const facts = factsOf(outcome);
    expect(facts.values['paidAmount']).toBeUndefined();
    expect(facts.values['receiptDate']).toBeUndefined();
    expect(facts.values['receiptTime']).toBeUndefined();
    expect(facts.values['originalTotal']).toBe('300.00');
    expect(facts.values['discount']).toBe('60.00');
  });
});

const PDF_HEAD = new TextEncoder().encode('%PDF-1.7\n');

function pdfInput(fileName: string): ParseInput {
  return { materialId: 'm-pdf', fileName, mime: 'application/pdf', bytes: PDF_HEAD };
}

describe('L2 vision-model fallback for photographed 支付截图 (payment_screenshot)', () => {
  it('rescues an unrecognised payment screenshot via vision_model, normalising negative amounts and single-digit hours', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const bankShot = linesDoc(['招商银行电子回单', '已扣款 −¥1,178.48', '2026年9月17日 8:46:16', '全季酒店上海漕河泾店']);

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'payment_screenshot',
        isRefund: false,
        amount: { value: '−¥1,178.48', quote: '已扣款 −¥1,178.48' },
        payDate: { value: '2026-09-17', quote: '2026年9月17日 8:46:16' },
        payTime: { value: '8:46:16', quote: '2026年9月17日 8:46:16' },
        payee: { value: '全季酒店上海漕河泾店', quote: '全季酒店上海漕河泾店' },
        transactionNumber: { value: '4200000000202609170000000003', quote: '交易单号 4200000000202609170000000003' },
      },
    }));

    const outcome = await parseMaterial(photoInput('bank-pay.png', png), readersFor(bankShot), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.model).toBe('qwen-vl-max');
    expect(outcome).toMatchObject({
      outcome: 'recognised',
      kind: 'payment_screenshot',
      layout: 'llm_fallback',
      tier: 'l2',
      ocrBacked: true,
      kindLabel: '支付截图',
      missing: [],
      findings: [],
    });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    expect(outcome.candidates.every((c) => c.source === 'model:vision/qwen-vl-max')).toBe(true);
    expect(factsOf(outcome).values).toEqual({
      amount: '1178.48',
      payDate: '2026-09-17',
      payTime: '08:46:16',
      payee: '全季酒店上海漕河泾店',
      transactionNumber: '4200000000202609170000000003',
    });
  });

  it('escalates L1 payment_screenshot on missing payDate or low OCR score (< 0.90) on amount/payDate', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];

    // Trigger 2: L1 recognises payment_screenshot/labelled, but payDate is invalid (2026-02-30) -> missing: ['payDate'].
    const missingDateShot = linesDoc(['交易成功', '-178.48', '支付时间：2026-02-30 13:01:12']);
    // Trigger 4: L1 recognises cleanly, but amount OCR score is 0.81 (< 0.90) and misread as 179.48.
    const lowOcrAmountShot = linesDoc(['交易成功', '-179.48', '支付时间：2026-09-16 13:01:12'], { scores: { 0: 0.98, 1: 0.81, 2: 0.97 } });

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'payment_screenshot',
        isRefund: false,
        amount: { value: '-178.48', quote: '-178.48' },
        payDate: { value: '2026-09-16', quote: '2026-09-16 13:01:12' },
        payTime: { value: '13:01:12', quote: '2026-09-16 13:01:12' },
        payee: { value: '高德酒店', quote: '高德酒店' },
      },
    }));

    const rescuedMissing = await parseMaterial(photoInput('missing-paydate.png', png), readersFor(missingDateShot), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(rescuedMissing).toMatchObject({ outcome: 'recognised', kind: 'payment_screenshot', layout: 'labelled', tier: 'l2', missing: [] });

    const rescuedLowOcr = await parseMaterial(photoInput('low-ocr-pay.png', png), readersFor(lowOcrAmountShot), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(rescuedLowOcr).toMatchObject({ outcome: 'recognised', kind: 'payment_screenshot', layout: 'labelled', tier: 'l2', missing: [] });
    if (rescuedLowOcr.outcome !== 'recognised') throw new Error('expected recognised');
    expect(factsOf(rescuedLowOcr).values['amount']).toBe('178.48');
    expect(factsOf(rescuedLowOcr).sources['amount']).toBe('model:vision/qwen-vl-max');
    expect(fake.requests).toHaveLength(2);
  });

  it('rejects refund screenshots (+amount, isRefund, or refund wording) so they stay unrecognised', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const refundPhoto = linesDoc(['退款成功', '+178.48', '退款时间：2026-09-18 10:00:00']);
    fake = await startFakeOpenAiServer();

    const refundResponses = [
      {
        kind: 'payment_screenshot',
        isRefund: true,
        amount: { value: '178.48', quote: '+178.48' },
        payDate: { value: '2026-09-18', quote: '2026-09-18' },
      },
      {
        kind: 'payment_screenshot',
        isRefund: false,
        amount: { value: '+178.48', quote: '+178.48' },
        payDate: { value: '2026-09-18', quote: '2026-09-18' },
      },
      {
        kind: 'payment_screenshot',
        isRefund: false,
        status: { value: '退款成功', quote: '退款成功' },
        amount: { value: '178.48', quote: '178.48' },
        payDate: { value: '2026-09-18', quote: '2026-09-18' },
      },
      {
        kind: 'payment_screenshot',
        amount: { value: '178.48', quote: '全额退款 178.48' },
        payDate: { value: '2026-09-18', quote: '退款时间：2026-09-18' },
      },
    ];

    for (const content of refundResponses) {
      fake.setHandler(() => ({ content }));
      const outcome = await parseMaterial(photoInput('refund.png', png), readersFor(refundPhoto), LAYOUTS, {
        llm: llmFor(fake),
        prepareVisionImages: fakeVision,
      });
      expect(outcome).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
    }
  });

  it('leaves blurry payment_screenshot digits empty (宁缺毋猜), drops malformed payTime/transactionNumber, and refuses clean text-layer PDFs', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const blurryShot = linesDoc(['支付成功', '模糊']);

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'payment_screenshot',
        isRefund: false,
        amount: { value: '-178.48', quote: '-178.48' },
        payDate: null,
        payTime: { value: '1点', quote: '1点' },
        transactionNumber: { value: '12345', quote: '12345' },
      },
    }));

    const blurry = await parseMaterial(photoInput('blur-pay.png', png), readersFor(blurryShot), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(blurry).toMatchObject({ outcome: 'recognised', kind: 'payment_screenshot', tier: 'l2', missing: ['payDate'], findings: [] });
    if (blurry.outcome !== 'recognised') throw new Error('expected recognised');
    expect(factsOf(blurry).values).toEqual({ amount: '178.48' });

    // Clean text-layer PDF must NOT be classified as payment_screenshot.
    const textPdf = linesDoc(['某付款通知书', '金额 -178.48', '日期 2026-09-16'], { mediaType: 'pdf' });
    fake.setHandler(() => ({
      content: {
        kind: 'payment_screenshot',
        isRefund: false,
        amount: { value: '178.48', quote: '-178.48' },
        payDate: { value: '2026-09-16', quote: '2026-09-16' },
      },
    }));
    const rejectedPdf = await parseMaterial(pdfInput('notice.pdf'), readersFor(textPdf), LAYOUTS, { llm: llmFor(fake) });
    expect(rejectedPdf).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
  });
});

describe('L2 vision-model fallback for photographed 出租车车费发票 (taxi_receipt)', () => {
  it('rescues an unrecognised photographed taxi_receipt, derives city from cityOfInvoiceCode when explicit city is absent, and normalises short year and distance', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const unrecognisedTaxiPhoto = linesDoc(['机打车费凭条', '131002325021', '04213377', '26-08-15', '32.00']);

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '131002325021', quote: '代码 131002325021' },
        invoiceNumber: { value: '04213377', quote: '号码 04213377' },
        travelDate: { value: '26-08-15', quote: '日期 26-08-15' },
        totalAmount: { value: '¥32.00', quote: '金额 ¥32.00' },
        plate: { value: '沪FM1234', quote: '车号 沪FM1234' },
        boardTime: { value: '8:15', quote: '上车 8:15' },
        alightTime: { value: '08:40', quote: '下车 08:40' },
        distance: { value: '11.4公里', quote: '里程 11.4公里' },
        city: null,
      },
    }));

    const outcome = await parseMaterial(photoInput('taxi-photo.png', png), readersFor(unrecognisedTaxiPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.model).toBe('qwen-vl-max');
    expect(outcome).toMatchObject({
      outcome: 'recognised',
      kind: 'taxi_receipt',
      layout: 'llm_fallback',
      tier: 'l2',
      ocrBacked: true,
      kindLabel: '出租车车费发票（照片）',
      missing: [],
      findings: [],
    });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    expect(outcome.candidates.every((c) => c.source === 'model:vision/qwen-vl-max')).toBe(true);
    expect(factsOf(outcome).values).toEqual({
      invoiceCode: '131002325021',
      invoiceNumber: '04213377',
      travelDate: '2026-08-15',
      totalAmount: '32.00',
      plate: '沪FM1234',
      boardTime: '08:15',
      alightTime: '08:40',
      distance: '11.4 km',
      city: '上海',
    });
    expect(outcome.candidates.find((c) => c.key === 'city')?.evidence).toBe('derived');
    expect(outcome.candidates.find((c) => c.key === 'travelDate')?.evidence).toBe('derived');
  });

  it('keeps verbatim explicit city, drops landmark-guessed city in favour of cityOfInvoiceCode, leaves province-code city empty, and notes city_mismatch', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const taxiPhoto = linesDoc(['出租车凭条']);
    fake = await startFakeOpenAiServer();

    // 1. Explicit printed city with province-level code (13300 = Zhejiang, no city code) -> explicit '杭州'.
    fake.setHandler(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '133002325021', quote: '133002325021' },
        invoiceNumber: { value: '04213377', quote: '04213377' },
        travelDate: { value: '2026-08-15', quote: '2026-08-15' },
        totalAmount: { value: '35.00', quote: '35.00' },
        city: { value: '杭州', quote: '杭州市出租汽车发票' },
      },
    }));
    const explicit = await parseMaterial(photoInput('hz.png', png), readersFor(taxiPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    if (explicit.outcome !== 'recognised') throw new Error('expected recognised');
    expect(factsOf(explicit).values['city']).toBe('杭州');
    expect(explicit.candidates.find((c) => c.key === 'city')?.evidence).toBe('explicit');
    expect(explicit.findings).toEqual([]);

    // 2. Landmark-guessed city (quote does not name city) -> dropped; falls back to cityOfInvoiceCode (3100 -> 上海, derived).
    fake.setHandler(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '131002325021', quote: '131002325021' },
        invoiceNumber: { value: '04213377', quote: '04213377' },
        travelDate: { value: '2026-08-15', quote: '2026-08-15' },
        totalAmount: { value: '32.00', quote: '32.00' },
        city: { value: '上海', quote: '浦东机场' },
      },
    }));
    const landmarkFallback = await parseMaterial(photoInput('landmark.png', png), readersFor(taxiPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    if (landmarkFallback.outcome !== 'recognised') throw new Error('expected recognised');
    expect(factsOf(landmarkFallback).values['city']).toBe('上海');
    expect(landmarkFallback.candidates.find((c) => c.key === 'city')?.evidence).toBe('derived');

    // 3. Province-level code + no explicit city -> city omitted (宁缺毋猜).
    fake.setHandler(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '133002325021', quote: '133002325021' },
        invoiceNumber: { value: '04213377', quote: '04213377' },
        travelDate: { value: '2026-08-15', quote: '2026-08-15' },
        totalAmount: { value: '35.00', quote: '35.00' },
        city: null,
      },
    }));
    const provinceOnly = await parseMaterial(photoInput('province.png', png), readersFor(taxiPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    if (provinceOnly.outcome !== 'recognised') throw new Error('expected recognised');
    expect(factsOf(provinceOnly).values['city']).toBeUndefined();

    // 4. Explicit printed city disagrees with cityOfInvoiceCode -> keeps explicit city and emits city_mismatch advisory.
    fake.setHandler(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '131002325021', quote: '131002325021' },
        invoiceNumber: { value: '04213377', quote: '04213377' },
        travelDate: { value: '2026-08-15', quote: '2026-08-15' },
        totalAmount: { value: '32.00', quote: '32.00' },
        city: { value: '杭州', quote: '杭州市出租汽车发票' },
      },
    }));
    const mismatched = await parseMaterial(photoInput('mismatch.png', png), readersFor(taxiPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    if (mismatched.outcome !== 'recognised') throw new Error('expected recognised');
    expect(mismatched.findings).toContainEqual(expect.objectContaining({ kind: 'advisory', code: 'city_mismatch' }));
  });

  it('escalates L1 taxi_receipt on missing slot, invalid_date validation failure, and low OCR score (< 0.90) on key fields including invoiceCode', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];

    // Trigger 2: L1 recognises taxi_receipt/machine_printed, missing totalAmount.
    const missingTotal = linesDoc(['上海出租汽车发票', '发票代码：131002325021', '发票号码：04213377', '日期：26-08-15']);
    // Trigger 3: L1 validation failure (invalid_date).
    const invalidDate = linesDoc(['上海出租汽车发票', '发票代码：131002325021', '发票号码：04213377', '日期：26-02-30', '金额：32.00']);
    // Trigger 4: L1 complete but invoiceCode OCR score is 0.75 (< 0.90).
    const lowOcrCode = linesDoc(['上海出租汽车发票', '发票代码：131002325029', '发票号码：04213377', '日期：26-08-15', '金额：32.00'], {
      scores: { 0: 0.96, 1: 0.75, 2: 0.96, 3: 0.96, 4: 0.96 },
    });

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '131002325021', quote: '发票代码：131002325021' },
        invoiceNumber: { value: '04213377', quote: '发票号码：04213377' },
        travelDate: { value: '2026-08-15', quote: '日期：26-08-15' },
        totalAmount: { value: '32.00', quote: '金额：32.00' },
      },
    }));

    for (const doc of [missingTotal, invalidDate, lowOcrCode]) {
      const outcome = await parseMaterial(photoInput('taxi-escalate.png', png), readersFor(doc), LAYOUTS, {
        llm: llmFor(fake),
        prepareVisionImages: fakeVision,
      });
      expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'taxi_receipt', layout: 'machine_printed', tier: 'l2', missing: [], findings: [] });
      if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
      expect(factsOf(outcome).values).toMatchObject({ invoiceCode: '131002325021', travelDate: '2026-08-15', totalAmount: '32.00', city: '上海' });
    }
    expect(fake.requests).toHaveLength(3);
  });

  it('enforces KINDS.taxi_receipt.check and date/amount checks, leaves blurry digits empty, and refuses clean text-layer PDFs', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const taxiPhoto = linesDoc(['出租车凭条']);

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '12345', quote: '12345' }, // invalid (must be 10 or 12 digits)
        invoiceNumber: { value: '0421337', quote: '0421337' }, // invalid (must be 8 digits)
        travelDate: { value: '2026-02-30', quote: '2026-02-30' }, // invalid calendar date
        totalAmount: { value: '0.00', quote: '0.00' }, // non-positive
      },
    }));

    const invalid = await parseMaterial(photoInput('bad-taxi.png', png), readersFor(taxiPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(invalid).toMatchObject({ outcome: 'recognised', kind: 'taxi_receipt', tier: 'l2' });
    if (invalid.outcome !== 'recognised') throw new Error('expected recognised');
    expect(invalid.missing).toEqual(['invoiceCode', 'invoiceNumber', 'travelDate', 'totalAmount']);
    expect(invalid.findings.map((f) => ({ kind: f.kind, code: f.code }))).toEqual([
      { kind: 'validation', code: 'invalid_invoice_code' },
      { kind: 'validation', code: 'invalid_invoice_number' },
      { kind: 'validation', code: 'invalid_date' },
      { kind: 'validation', code: 'invalid_amount' },
    ]);

    // Blurry digits left null -> missing with zero validation findings (宁缺毋猜).
    fake.setHandler(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '131002325021', quote: '131002325021' },
        invoiceNumber: null,
        travelDate: { value: '2026-08-15', quote: '2026-08-15' },
        totalAmount: { value: '32.00', quote: '32.00' },
      },
    }));
    const blurry = await parseMaterial(photoInput('blur-taxi.png', png), readersFor(taxiPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(blurry).toMatchObject({ outcome: 'recognised', kind: 'taxi_receipt', tier: 'l2', missing: ['invoiceNumber'], findings: [] });

    // Clean text-layer PDF must NOT be classified as taxi_receipt.
    const textPdf = linesDoc(['某车费单', '131002325021', '04213377', '32.00'], { mediaType: 'pdf' });
    fake.setHandler(() => ({
      content: {
        kind: 'taxi_receipt',
        invoiceCode: { value: '131002325021', quote: '131002325021' },
        invoiceNumber: { value: '04213377', quote: '04213377' },
        travelDate: { value: '2026-08-15', quote: '2026-08-15' },
        totalAmount: { value: '32.00', quote: '32.00' },
      },
    }));
    const rejectedPdf = await parseMaterial(pdfInput('not-taxi.pdf'), readersFor(textPdf), LAYOUTS, { llm: llmFor(fake) });
    expect(rejectedPdf).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
  });
});

const HOTEL_EINVOICE_QR = '01,31,,26312000000098127734,3640.00,20260822,,A1B2C3D4';
const DINING_EINVOICE_QR = '01,32,,26312000000103317790,240.00,20260814,,E5F6A7B8';

function validHotelInvoiceJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'vat_invoice',
    invoiceNumber: { value: '26312000000098127734', quote: '发票号码：26312000000098127734' },
    issueDate: { value: '2026-08-22', quote: '开票日期：2026年08月22日' },
    invoiceType: { value: '增值税专用发票', quote: '电子发票（增值税专用发票）' },
    buyerName: { value: '某某科技（上海）有限公司', quote: '名称：某某科技（上海）有限公司' },
    buyerTaxId: { value: '91310000MA1K23456X', quote: '91310000MA1K23456X' },
    sellerName: { value: '上海全季酒店管理有限公司', quote: '名称：上海全季酒店管理有限公司' },
    sellerTaxId: { value: '91310000MA1H98765Y', quote: '91310000MA1H98765Y' },
    itemName: { value: '＊住宿服务＊住宿费', quote: '*住宿服务*住宿费' },
    netAmount: { value: '3433.96', quote: '¥3433.96' },
    taxAmount: { value: '206.04', quote: '¥206.04' },
    totalAmount: { value: '3640.00', quote: '¥3640.00' },
    ...overrides,
  };
}

describe('L2 vision-model field repair for anchored 全电发票 (vat_invoice) and unanchored refusal', () => {
  it('repairs L1-anchored photographed and scanned PDF vat_invoice on missing required fields, total_not_conserved, and low OCR score (< 0.90)', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const baseInvoice = caseDoc('fixture-m01-hotel-invoice');

    // Trigger 2: L1 recognises photo vat_invoice, but OCR dropped totalAmount -> missing: ['totalAmount'].
    const missingTotalPhoto: ParseDoc = {
      ...baseInvoice,
      mediaType: 'image',
      observations: baseInvoice.observations.filter((o) => !o.text.includes('3640.00')),
    };

    // Trigger 3: L1 recognises photo vat_invoice, but OCR misread totalAmount as 3640.01 -> total_not_conserved.
    const unconservedPhoto: ParseDoc = {
      ...baseInvoice,
      mediaType: 'image',
      observations: baseInvoice.observations.map((o) => (o.text.includes('3640.00') ? { ...o, text: o.text.replace('3640.00', '3640.01'), raw: o.raw.replace('3640.00', '3640.01') } : o)),
    };

    // Trigger 4: Scanned PDF vat_invoice with low OCR score (< 0.90) on netAmount (3433.96).
    const lowOcrScanned: ParseDoc = {
      ...baseInvoice,
      mediaType: 'image',
      scanned: true,
      observations: baseInvoice.observations.map((o) => ({
        ...o,
        score: o.text.includes('3433.96') ? 0.76 : 0.97,
      })),
    };

    fake = await startFakeOpenAiServer(() => ({ content: validHotelInvoiceJson() }));

    for (const [label, doc] of [
      ['missing-total.png', missingTotalPhoto],
      ['unconserved.png', unconservedPhoto],
      ['low-ocr-scan.pdf', lowOcrScanned],
    ] as const) {
      const outcome = await parseMaterial(photoInput(label, png), readersFor(doc), LAYOUTS, {
        llm: llmFor(fake),
        prepareVisionImages: fakeVision,
      });
      expect(outcome, label).toMatchObject({
        outcome: 'recognised',
        kind: 'vat_invoice',
        layout: 'einvoice',
        tier: 'l2',
        ocrBacked: true,
        kindLabel: '全电发票（专票）',
        missing: [],
      });
      if (outcome.outcome !== 'recognised') throw new Error(`expected recognised for ${label}`);
      expect(outcome.findings.filter((f) => f.kind === 'validation')).toEqual([]);
      expect(outcome.findings).toContainEqual(expect.objectContaining({ kind: 'advisory', code: 'qr_unreadable' }));
      const facts = factsOf(outcome);
      expect(facts.values).toMatchObject({
        invoiceNumber: '26312000000098127734',
        issueDate: '2026-08-22',
        invoiceType: '专票',
        sellerName: '上海全季酒店管理有限公司',
        itemName: '*住宿服务*住宿费',
        netAmount: '3433.96',
        taxAmount: '206.04',
        totalAmount: '3640.00',
      });
      expect(facts.origins['netAmount']).toBe('model');
      expect(facts.sources['totalAmount']).toBe('model:vision/qwen-vl-max');
      expect(KINDS.vat_invoice.identity?.(facts.values)).toBe('einvoice-20:26312000000098127734');
      expect(KINDS.vat_invoice.check?.(facts.values)).toBeNull();
    }
    expect(fake.requests).toHaveLength(3);

    // Clean photo vat_invoice (all scores >= 0.90, complete, conserved) stays L1-only with zero L2 call.
    const cleanPhoto: ParseDoc = {
      ...baseInvoice,
      mediaType: 'image',
      observations: baseInvoice.observations.map((o) => ({ ...o, score: 0.97 })),
    };
    const cleanOutcome = await parseMaterial(photoInput('clean-vat.png', png), readersFor(cleanPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(cleanOutcome).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', layout: 'einvoice' });
    expect(fake.requests).toHaveLength(3);
  });

  it('repairs QR-anchored photo/scanned vat_invoice when L1 OCR is unrecognised, preserving QR candidates and match/differs advisories', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];

    // L1 fails to recognise (garbled OCR), but QR code decoded a valid 全电发票 payload.
    const qrAnchoredPhoto = linesDoc(['模糊发票照片', '¥3640.00'], { mediaType: 'image', codes: [HOTEL_EINVOICE_QR] });

    // 1. Model agrees with QR -> qr_match advisory, model wins in factsOf, QR_SOURCE preserved alongside.
    fake = await startFakeOpenAiServer(() => ({ content: validHotelInvoiceJson() }));
    const matched = await parseMaterial(photoInput('qr-match.png', png), readersFor(qrAnchoredPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(matched).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', layout: 'llm_fallback', tier: 'l2', ocrBacked: true, missing: [] });
    if (matched.outcome !== 'recognised') throw new Error('expected recognised');
    expect(matched.findings).toEqual([
      { kind: 'advisory', code: 'qr_match', message: '二维码核对一致：发票号码、开票日期、价税合计、票种' },
    ]);
    expect(matched.candidates.filter((c) => c.source === QR_SOURCE).map((c) => c.key).sort()).toEqual([
      'invoiceNumber',
      'invoiceType',
      'issueDate',
      'totalAmount',
    ]);
    const matchedFacts = factsOf(matched);
    expect(matchedFacts.origins['invoiceNumber']).toBe('model');
    expect(KINDS.vat_invoice.identity?.(matchedFacts.values)).toBe('einvoice-20:26312000000098127734');

    // 2. QR disagrees on totalAmount -> qr_differs advisory (non-blocking), model face wins.
    const qrDiffDoc = linesDoc(['模糊发票照片'], {
      mediaType: 'image',
      scanned: true,
      codes: [HOTEL_EINVOICE_QR.replace('3640.00', '3640.99')],
    });
    const differed = await parseMaterial(photoInput('qr-diff.pdf', png), readersFor(qrDiffDoc), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    if (differed.outcome !== 'recognised') throw new Error('expected recognised');
    expect(differed.findings).toEqual([
      { kind: 'advisory', code: 'qr_differs', message: '二维码与票面不一致，仅作提示，以票面为准：价税合计 票面 3640.00，二维码 3640.99' },
    ]);
    expect(factsOf(differed).values['totalAmount']).toBe('3640.00');

    // 3. Zero-tax invoice (taxAmount = 0.00) and blurry invoiceNumber left null -> QR fills invoiceNumber while model repairs rest.
    const zeroTaxQrDoc = linesDoc(['模糊餐饮发票'], { mediaType: 'image', codes: [DINING_EINVOICE_QR] });
    fake.setHandler(() => ({
      content: validHotelInvoiceJson({
        invoiceNumber: null, // blurry on face -> QR fills
        issueDate: { value: '2026-08-14', quote: '2026年08月14日' },
        invoiceType: { value: '普通发票', quote: '普通发票' },
        sellerName: { value: '上海某某餐饮有限公司', quote: '上海某某餐饮有限公司' },
        itemName: { value: '*餐饮服务*餐费', quote: '*餐饮服务*餐费' },
        netAmount: { value: '240.00', quote: '¥240.00' },
        taxAmount: { value: '0.00', quote: '¥0.00' },
        totalAmount: { value: '240.00', quote: '¥240.00' },
      }),
    }));
    const zeroTax = await parseMaterial(photoInput('zero-tax.png', png), readersFor(zeroTaxQrDoc), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(zeroTax).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', tier: 'l2', kindLabel: '全电发票（普票）', missing: [] });
    if (zeroTax.outcome !== 'recognised') throw new Error('expected recognised');
    expect(zeroTax.findings.filter((f) => f.kind === 'validation')).toEqual([]);
    expect(factsOf(zeroTax).values).toMatchObject({
      invoiceNumber: '26312000000103317790',
      netAmount: '240.00',
      taxAmount: '0.00',
      totalAmount: '240.00',
    });
    expect(factsOf(zeroTax).origins['invoiceNumber']).toBe('other');
    expect(KINDS.vat_invoice.identity?.(factsOf(zeroTax).values)).toBe('einvoice-20:26312000000103317790');
  });

  it('enforces exact-cent conservation (never back-calculating), 20-digit invoiceNumber, valid dates, and accepts any non-empty itemName (ADR-0045)', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    const qrPhoto = linesDoc(['模糊发票'], { mediaType: 'image', codes: [HOTEL_EINVOICE_QR] });
    const l1BrokenPhoto: ParseDoc = {
      ...caseDoc('fixture-m01-hotel-invoice'),
      mediaType: 'image',
      observations: caseDoc('fixture-m01-hotel-invoice').observations.filter((o) => !o.text.includes('3640.00')),
    };
    fake = await startFakeOpenAiServer();

    // 1. Unconserved amounts (3433.91 + 206.04 != 3640.00) -> validation finding total_not_conserved (never back-calculated).
    fake.setHandler(() => ({ content: validHotelInvoiceJson({ netAmount: { value: '3433.91', quote: '3433.91' } }) }));
    const unconserved = await parseMaterial(photoInput('unconserved.png', png), readersFor(l1BrokenPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(unconserved).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', tier: 'l2' });
    if (unconserved.outcome !== 'recognised') throw new Error('expected recognised');
    expect(unconserved.findings).toContainEqual(expect.objectContaining({ kind: 'validation', code: 'total_not_conserved' }));

    // 2. Blurry netAmount left null -> MUST stay in missing (never back-calculated as total - tax!).
    fake.setHandler(() => ({ content: validHotelInvoiceJson({ netAmount: null }) }));
    const blurryNet = await parseMaterial(photoInput('blurry-net.png', png), readersFor(l1BrokenPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(blurryNet).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', tier: 'l2', missing: ['netAmount'] });
    if (blurryNet.outcome !== 'recognised') throw new Error('expected recognised');
    expect(factsOf(blurryNet).values['netAmount']).toBeUndefined();

    // 3. Malformed invoiceNumber (18 digits) and invalid calendar issueDate -> validation findings & not adopted.
    fake.setHandler(() => ({
      content: validHotelInvoiceJson({
        invoiceNumber: { value: '263120000000981277', quote: '263120000000981277' },
        issueDate: { value: '2026-02-30', quote: '2026-02-30' },
      }),
    }));
    const badMeta = await parseMaterial(photoInput('bad-meta.png', png), readersFor(l1BrokenPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    if (badMeta.outcome !== 'recognised') throw new Error('expected recognised');
    expect(badMeta.missing).toEqual(expect.arrayContaining(['invoiceNumber', 'issueDate']));
    expect(badMeta.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['invalid_invoice_number', 'invalid_date']));

    // 4. Non-transport, non-accommodation itemName (*办公用品*打印纸) on a QR-anchored photo is accepted and defaults to 招待费 (ADR-0045).
    fake.setHandler(() => ({
      content: validHotelInvoiceJson({
        itemName: { value: '*办公用品*打印纸', quote: '*办公用品*打印纸' },
      }),
    }));
    const defaultHospitality = await parseMaterial(photoInput('office-qr.png', png), readersFor(qrPhoto), LAYOUTS, {
      llm: llmFor(fake),
      prepareVisionImages: fakeVision,
    });
    expect(defaultHospitality).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', tier: 'l2', missing: [] });
    if (defaultHospitality.outcome !== 'recognised') throw new Error('expected recognised');
    expect(factsOf(defaultHospitality).values['itemName']).toBe('*办公用品*打印纸');
    expect(KINDS.vat_invoice.categoryLabel(factsOf(defaultHospitality).values)).toBe('招待费');
  });

  it('enforces the strict vat_invoice anchor predicate and unconditionally refuses unanchored vat_invoice or rail_ticket fabrication', async () => {
    const png = await makeSyntheticPng();
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];
    fake = await startFakeOpenAiServer(() => ({ content: validHotelInvoiceJson() }));

    // 1. Clean text-layer PDF vat_invoice with missing totalAmount MUST NOT escalate to L2.
    const textLayerMissingVat: ParseDoc = {
      ...caseDoc('fixture-m01-hotel-invoice'),
      mediaType: 'pdf',
      observations: caseDoc('fixture-m01-hotel-invoice').observations.filter((o) => !o.text.includes('3640.00')),
    };
    const textVatOutcome = await parseMaterial(pdfInput('text-vat.pdf'), readersFor(textLayerMissingVat), LAYOUTS, { llm: llmFor(fake) });
    expect(textVatOutcome).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', missing: ['totalAmount'] });
    expect(fake.requests).toHaveLength(0);

    // 2. Clean text-layer PDF that is L1 unrecognised EVEN WITH a valid 全电 QR MUST NOT anchor as vat_invoice.
    const textWithQr: ParseDoc = {
      ...linesDoc(['某非标准单据', '¥3640.00'], { mediaType: 'pdf', codes: [HOTEL_EINVOICE_QR] }),
    };
    const refusedTextWithQr = await parseMaterial(pdfInput('text-qr.pdf'), readersFor(textWithQr), LAYOUTS, { llm: llmFor(fake) });
    expect(refusedTextWithQr).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

    // 3. Photos with NO QR or NON-全电 QR (URL, type 04, invalid QR date, 8-digit legacy code) MUST NOT anchor.
    const unanchoredPhotos = [
      linesDoc(['普通收款收据', '金额 3640.00'], { mediaType: 'image', codes: [] }),
      linesDoc(['普通收款收据', '金额 3640.00'], { mediaType: 'image', codes: ['https://example.com/pay'] }),
      linesDoc(['普通收款收据', '金额 3640.00'], { mediaType: 'image', codes: ['01,04,,26312000000098127734,3640.00,20260822,,X'] }),
      linesDoc(['普通收款收据', '金额 3640.00'], { mediaType: 'image', codes: ['01,31,,26312000000098127734,3640.00,20260230,,X'] }),
      linesDoc(['普通收款收据', '金额 3640.00'], { mediaType: 'image', codes: ['01,10,131002325021,04213377,32.00,20260815,,X'] }),
    ];
    for (const doc of unanchoredPhotos) {
      fake.setHandler(() => ({ content: validHotelInvoiceJson() }));
      expect(
        await parseMaterial(photoInput('unanchored-vat.png', png), readersFor(doc), LAYOUTS, {
          llm: llmFor(fake),
          prepareVisionImages: fakeVision,
        }),
      ).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

      fake.setHandler(() => ({
        content: {
          kind: 'rail_ticket',
          invoiceNumber: { value: '26312000000098127734', quote: '26312000000098127734' },
          totalAmount: { value: '553.00', quote: '553.00' },
        },
      }));
      expect(
        await parseMaterial(photoInput('unanchored-rail.png', png), readersFor(doc), LAYOUTS, {
          llm: llmFor(fake),
          prepareVisionImages: fakeVision,
        }),
      ).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
    }
  });
});
