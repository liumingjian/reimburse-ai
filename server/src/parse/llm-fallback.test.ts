import { PDFDocument } from '@cantoo/pdf-lib';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import type { ParseDoc, TextObservation } from './doc';
import type { Recognised } from './dispatch';
import { KEY_OCR_FIELDS, OCR_ESCALATION_THRESHOLD, modalityOf, shouldEscalate } from './escalate';
import { factsOf } from './facts';
import { LAYOUTS } from './layouts';
import { DEFAULT_LLM_CONCURRENCY, DEFAULT_LLM_TIMEOUT_MS, LLM_PROMPT_VERSION, llmConfigFromEnv, type LlmConfig } from './llm-config';
import { parseMaterial, runL1, runL2, type ParseInput } from './material';
import type { DocReaders } from './readers';
import { startFakeOpenAiServer, type FakeOpenAiServer } from './testing/fake-openai';

let fake: FakeOpenAiServer | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

describe('llmConfigFromEnv', () => {
  it('returns null when BAOX_LLM_BASE_URL is unset, blank, invalid, or neither model is configured', () => {
    expect(llmConfigFromEnv({})).toBeNull();
    expect(llmConfigFromEnv({ BAOX_LLM_BASE_URL: '   ', BAOX_LLM_TEXT_MODEL: 'qwen-plus' })).toBeNull();
    expect(llmConfigFromEnv({ BAOX_LLM_BASE_URL: 'not-a-url', BAOX_LLM_TEXT_MODEL: 'qwen-plus' })).toBeNull();
    expect(llmConfigFromEnv({ BAOX_LLM_BASE_URL: 'ftp://example.com/v1', BAOX_LLM_TEXT_MODEL: 'qwen-plus' })).toBeNull();
    expect(llmConfigFromEnv({ BAOX_LLM_BASE_URL: 'https://api.example.com/v1' })).toBeNull();
  });

  it('parses configured endpoint, trims trailing slash, applies defaults and clamps concurrency to 1..4', () => {
    expect(LLM_PROMPT_VERSION).toBe('3');
    expect(
      llmConfigFromEnv({
        BAOX_LLM_BASE_URL: 'https://api.example.com/v1///',
        BAOX_LLM_API_KEY: ' sk-secret ',
        BAOX_LLM_TEXT_MODEL: ' qwen-plus ',
        BAOX_LLM_VISION_MODEL: ' qwen-vl-max ',
      }),
    ).toEqual({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-secret',
      textModel: 'qwen-plus',
      visionModel: 'qwen-vl-max',
      timeoutMs: DEFAULT_LLM_TIMEOUT_MS,
      concurrency: DEFAULT_LLM_CONCURRENCY,
    });

    expect(
      llmConfigFromEnv({
        BAOX_LLM_BASE_URL: 'http://127.0.0.1:9000/v1',
        BAOX_LLM_TEXT_MODEL: 'qwen-plus',
        BAOX_LLM_TIMEOUT_MS: '12500',
        BAOX_LLM_CONCURRENCY: '99',
      }),
    ).toMatchObject({ timeoutMs: 12500, concurrency: 4, visionModel: '', apiKey: '' });

    expect(
      llmConfigFromEnv({
        BAOX_LLM_BASE_URL: 'http://127.0.0.1:9000/v1',
        BAOX_LLM_VISION_MODEL: 'qwen-vl-max',
        BAOX_LLM_CONCURRENCY: '0',
      }),
    ).toMatchObject({ concurrency: 1, textModel: '', visionModel: 'qwen-vl-max' });

    expect(
      llmConfigFromEnv({
        BAOX_LLM_BASE_URL: 'https://api.example.com/v1',
        BAOX_LLM_TEXT_MODEL: 'gpt-6.2-sol',
        BAOX_LLM_REASONING_EFFORT: ' HIGH ',
      }),
    ).toMatchObject({ textModel: 'gpt-6.2-sol', reasoningEffort: 'high' });

    expect(
      llmConfigFromEnv({
        BAOX_LLM_BASE_URL: 'https://api.example.com/v1',
        BAOX_LLM_TEXT_MODEL: 'gpt-6.2-sol',
        BAOX_LLM_REASONING_EFFORT: 'bogus',
      })?.reasoningEffort,
    ).toBeUndefined();
  });
});

describe('startFakeOpenAiServer', () => {
  it('serves POST /v1/chat/completions over loopback, records requests, and tracks maxInFlight', async () => {
    fake = await startFakeOpenAiServer(async (req) => ({
      delayMs: 30,
      content: { echo: req.model },
    }));

    const call = (model: string) =>
      fetch(`${fake!.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
      });

    const [r1, r2] = await Promise.all([call('m-a'), call('m-b')]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const body1 = (await r1.json()) as { choices: { message: { content: string } }[] };
    expect(JSON.parse(body1.choices[0]!.message.content)).toEqual({ echo: 'm-a' });
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]?.headers['authorization']).toBe('Bearer test-key');
    expect(fake.maxInFlight).toBe(2);
    expect(fake.inFlight).toBe(0);
  });
});

describe('shouldEscalate & modalityOf', () => {
  const obs = (id: string, text: string, score?: number): TextObservation => ({
    id,
    page: 1,
    x: 20,
    y: 700,
    width: 120,
    height: 14,
    text,
    raw: text,
    ...(score !== undefined ? { score } : {}),
  });

  const docOf = (mediaType: 'pdf' | 'image', observations: TextObservation[], scanned?: boolean): ParseDoc => ({
    mediaType,
    pageCount: 1,
    observations,
    codes: [],
    ...(scanned ? { scanned: true } : {}),
  });

  const recognised = (overrides: Partial<Recognised> = {}): Recognised => ({
    outcome: 'recognised',
    kind: 'hotel_folio',
    layout: 'labelled',
    parserVersion: '4',
    kindLabel: '酒店结账单',
    candidates: [
      { key: 'checkIn', value: '2026-08-09', source: 'rule:hotel_folio/labelled', parserVersion: '4', evidence: 'explicit', refs: [{ page: 1, observationIds: ['p1.1'], text: '2026-08-09' }] },
      { key: 'checkOut', value: '2026-08-12', source: 'rule:hotel_folio/labelled', parserVersion: '4', evidence: 'explicit', refs: [{ page: 1, observationIds: ['p1.2'], text: '2026-08-12' }] },
      { key: 'folioTotal', value: '1200.00', source: 'rule:hotel_folio/labelled', parserVersion: '4', evidence: 'explicit', refs: [{ page: 1, observationIds: ['p1.3'], text: '1200.00' }] },
    ],
    findings: [],
    missing: [],
    ...overrides,
  });

  it('escalates unrecognised (no_layout), skips unreadable_document, ambiguous, and clean L1 outcomes', () => {
    const pdf = docOf('pdf', [obs('p1.1', '未知账单')]);
    expect(shouldEscalate(pdf, { outcome: 'unrecognised', reason: 'no_layout' })).toBe('unrecognised');
    expect(shouldEscalate(pdf, { outcome: 'unrecognised', reason: 'unreadable_document' })).toBeNull();
    expect(shouldEscalate(pdf, { outcome: 'ambiguous', layouts: [] })).toBeNull();
    expect(shouldEscalate(pdf, recognised())).toBeNull();
  });

  it('escalates missing required slots and deterministic validation findings, but ignores advisory-only findings and refuses rail_ticket / text-layer vat_invoice', () => {
    const pdf = docOf('pdf', [obs('p1.1', '2026-08-09')]);
    expect(shouldEscalate(pdf, recognised({ missing: ['checkOut'] }))).toBe('missing_required');
    expect(shouldEscalate(pdf, recognised({ findings: [{ kind: 'validation', code: 'dates_reversed', message: '日期颠倒' }] }))).toBe('validation_failed');
    expect(shouldEscalate(pdf, recognised({ findings: [{ kind: 'advisory', code: 'same_day_stay', message: '同日' }] }))).toBeNull();

    // Never escalate rail_ticket or clean text-layer vat_invoice.
    const rail = recognised({ kind: 'rail_ticket', layout: '12306', missing: ['trainNumber'] });
    const vat = recognised({ kind: 'vat_invoice', layout: 'einvoice', missing: ['sellerName'] });
    expect(shouldEscalate(pdf, rail)).toBeNull();
    expect(shouldEscalate(pdf, vat)).toBeNull();
    // Photo/scanned vat_invoice IS eligible for trigger detection (handled in #483).
    expect(shouldEscalate(docOf('image', [obs('p1.1', '发票', 0.95)]), vat)).toBe('missing_required');
  });

  it('escalates photo or scanned PDF when any key field is backed by an OCR score below 0.90, and skips >= 0.90 or non-key fields', () => {
    expect(OCR_ESCALATION_THRESHOLD).toBe(0.9);
    for (const key of ['checkIn', 'checkOut', 'folioTotal', 'totalAmount', 'travelDate', 'invoiceNumber', 'paidAmount', 'amount', 'payDate', 'netAmount', 'taxAmount', 'issueDate', 'itineraryTotal']) {
      expect(KEY_OCR_FIELDS.has(key), key).toBe(true);
    }

    const lowPhoto = docOf('image', [obs('p1.1', '2026-08-09', 0.89), obs('p1.2', '2026-08-12', 0.97), obs('p1.3', '1200.00', 0.98)]);
    expect(shouldEscalate(lowPhoto, recognised())).toBe('low_ocr_confidence');

    const scannedLow = docOf('image', [obs('p1.1', '2026-08-09', 0.95), obs('p1.2', '2026-08-12', 0.85), obs('p1.3', '1200.00', 0.95)], true);
    expect(shouldEscalate(scannedLow, recognised())).toBe('low_ocr_confidence');

    const atThreshold = docOf('image', [obs('p1.1', '2026-08-09', 0.9), obs('p1.2', '2026-08-12', 0.95), obs('p1.3', '1200.00', 0.95)]);
    expect(shouldEscalate(atThreshold, recognised())).toBeNull();

    // Non-key field with low score does not trigger escalation.
    const nonKeyLowDoc = docOf('image', [
      obs('p1.1', '2026-08-09', 0.96),
      obs('p1.2', '2026-08-12', 0.96),
      obs('p1.3', '1200.00', 0.96),
      obs('p1.4', '张三', 0.62),
    ]);
    const withGuest = recognised({
      candidates: [
        ...recognised().candidates,
        { key: 'guestName', value: '张三', source: 'rule:hotel_folio/labelled', parserVersion: '4', evidence: 'explicit', refs: [{ page: 1, observationIds: ['p1.4'], text: '张三' }] },
      ],
    });
    expect(shouldEscalate(nonKeyLowDoc, withGuest)).toBeNull();

    // Clean text-layer PDF never triggers low_ocr_confidence even if scores were injected.
    const pdfDoc = docOf('pdf', [obs('p1.1', '2026-08-09', 0.5), obs('p1.2', '2026-08-12', 0.95), obs('p1.3', '1200.00', 0.95)]);
    expect(shouldEscalate(pdfDoc, recognised())).toBeNull();
  });

  it('routes clean text-layer PDFs to text modality and photos or scanned PDFs to vision modality', () => {
    expect(modalityOf(docOf('pdf', [obs('p1.1', '行程单')]))).toBe('text');
    expect(modalityOf(docOf('image', [obs('p1.1', '结账单', 0.9)]))).toBe('vision');
    expect(modalityOf(docOf('image', [obs('p1.1', '结账单', 0.9)], true))).toBe('vision');
    expect(modalityOf(docOf('pdf', [], true))).toBe('vision');
    expect(modalityOf(docOf('pdf', []))).toBe('vision');
  });
});

const PDF_HEAD = new TextEncoder().encode('%PDF-1.7\n');

function pdfInput(fileName: string): ParseInput {
  return { materialId: 'm1', fileName, mime: 'application/pdf', bytes: PDF_HEAD };
}

function readersFor(doc: ParseDoc): DocReaders {
  return {
    pdf: async () => doc,
    image: async () => doc,
  };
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

function textLinesDoc(lines: string[], options: { mediaType?: 'pdf' | 'image'; scanned?: boolean; scores?: Record<number, number> } = {}): ParseDoc {
  const mediaType = options.mediaType ?? 'pdf';
  const observations: TextObservation[] = lines.map((text, index) => ({
    id: `p1.${index + 1}`,
    page: 1,
    x: 40,
    y: 760 - index * 24,
    width: 320,
    height: 14,
    text,
    raw: text,
    ...(options.scores?.[index] !== undefined ? { score: options.scores[index] } : {}),
  }));
  return {
    mediaType,
    pageCount: 1,
    observations,
    codes: [],
    ...(options.scanned ? { scanned: true } : {}),
  };
}

describe('L2 text-model fallback for long-tail 行程单', () => {
  const longTailItineraryDoc = textLinesDoc([
    '享道出行乘车凭证',
    '申请日期：2026-06-16  联系电话：13812345678  单号：26312000000138123456',
    '汇总：2段行程 总额 68.50 元',
    '行程A | 2026-06-15 08:30 | 上海市 | 虹桥火车站 -> 漕河泾开发区 | ¥38.50',
    '行程B | 2026-06-15 18:10 | 上海市 | 漕河泾开发区 -> 静安寺 | ¥30.00',
  ]);

  it('routes clean text-layer PDF to text_model, masks 11-digit mobiles while keeping 20-digit codes, and validates legs through L3', async () => {
    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'ride_itinerary',
        carrierLabel: { value: '享道出行', quote: '享道出行乘车凭证' },
        applyDate: { value: '2026-06-16', quote: '申请日期：2026-06-16' },
        segmentCount: { value: '2', quote: '2段行程' },
        itineraryTotal: { value: '68.50', quote: '总额 68.50 元' },
        segments: [
          {
            index: 1,
            date: { value: '2026-06-15', quote: '2026-06-15 08:30' },
            time: { value: '08:30', quote: '2026-06-15 08:30' },
            carrier: { value: '享道出行', quote: '享道出行乘车凭证' },
            carType: null,
            city: { value: '上海市', quote: '上海市' },
            origin: { value: '虹桥火车站', quote: '虹桥火车站' },
            destination: { value: '漕河泾开发区', quote: '漕河泾开发区' },
            amount: { value: '38.50', quote: '¥38.50' },
          },
          {
            index: 2,
            date: { value: '2026-06-15', quote: '2026-06-15 18:10' },
            time: { value: '18:10', quote: '2026-06-15 18:10' },
            carrier: { value: '享道出行', quote: '享道出行乘车凭证' },
            carType: null,
            city: { value: '上海市', quote: '上海市' },
            origin: { value: '漕河泾开发区', quote: '漕河泾开发区' },
            destination: { value: '静安寺', quote: '静安寺' },
            amount: { value: '30.00', quote: '¥30.00' },
          },
        ],
      },
    }));

    const outcome = await parseMaterial(pdfInput('xiangdao.pdf'), readersFor(longTailItineraryDoc), LAYOUTS, { llm: llmFor(fake) });

    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0]!;
    expect(req.model).toBe('qwen-plus');
    expect(req.headers['authorization']).toBe('Bearer sk-test');
    expect(req.body.response_format).toEqual({ type: 'json_object' });
    const userMsg = req.messages.find((m) => m.role === 'user');
    expect(typeof userMsg?.content).toBe('string');
    const sentText = String(userMsg?.content ?? '');
    expect(sentText).not.toContain('13812345678');
    expect(sentText).toContain('26312000000138123456');

    expect(outcome).toMatchObject({
      outcome: 'recognised',
      kind: 'ride_itinerary',
      layout: 'llm_fallback',
      tier: 'l2',
      parserVersion: LLM_PROMPT_VERSION,
      kindLabel: '享道出行行程单',
      missing: [],
      findings: [],
    });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    expect(outcome.ocrBacked).toBeUndefined();
    expect(outcome.candidates.every((c) => c.source === 'model:text/qwen-plus')).toBe(true);
    const facts = factsOf(outcome);
    expect(facts.values).toMatchObject({
      applyDate: '2026-06-16',
      segmentCount: '2',
      itineraryTotal: '68.50',
      'segments[0].date': '2026-06-15',
      'segments[0].city': '上海市',
      'segments[0].origin': '虹桥火车站',
      'segments[0].destination': '漕河泾开发区',
      'segments[0].amount': '38.50',
      'segments[1].amount': '30.00',
    });
    expect(facts.origins['itineraryTotal']).toBe('model');
    expect(facts.origins['segments[0].city']).toBe('model');

    // Verify runL1 + runL2 split contract (used by #484 concurrent coordinator).
    const l1 = await runL1(pdfInput('xiangdao.pdf'), readersFor(longTailItineraryDoc), LAYOUTS);
    expect(l1.outcome).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
    expect(l1.escalation).toMatchObject({ reason: 'unrecognised', modality: 'text' });
    const l2 = await runL2(l1.escalation!, llmFor(fake));
    expect(l2).toMatchObject({ outcome: 'recognised', kind: 'ride_itinerary', tier: 'l2' });
  });

  it('rejects unconserved leg totals and invalid dates or missing quotes as L3 validation findings with zero adopted legs', async () => {
    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'ride_itinerary',
        segmentCount: { value: '2', quote: '2段行程' },
        itineraryTotal: { value: '70.00', quote: '总额 70.00 元' },
        segments: [
          {
            index: 1,
            date: { value: '2026-06-15', quote: '2026-06-15' },
            origin: { value: '虹桥火车站', quote: '虹桥火车站' },
            destination: { value: '漕河泾开发区', quote: '漕河泾开发区' },
            amount: { value: '38.50', quote: '¥38.50' },
          },
          {
            index: 2,
            date: { value: '2026-06-15', quote: '2026-06-15' },
            origin: { value: '漕河泾开发区', quote: '漕河泾开发区' },
            destination: { value: '静安寺', quote: '静安寺' },
            amount: { value: '30.00', quote: '¥30.00' },
          },
        ],
      },
    }));

    const badSum = await parseMaterial(pdfInput('bad-sum.pdf'), readersFor(longTailItineraryDoc), LAYOUTS, { llm: llmFor(fake) });
    expect(badSum).toMatchObject({ outcome: 'recognised', kind: 'ride_itinerary', tier: 'l2' });
    if (badSum.outcome !== 'recognised') throw new Error('expected recognised');
    expect(badSum.findings).toContainEqual(expect.objectContaining({ kind: 'validation', code: 'segment_total_mismatch' }));
    expect(badSum.candidates.some((c) => c.key.startsWith('segments['))).toBe(false);

    // Invalid calendar date (2026-02-30) and missing quote on destination.
    fake.setHandler(() => ({
      content: {
        kind: 'ride_itinerary',
        segmentCount: { value: '1', quote: '1段行程' },
        itineraryTotal: { value: '38.50', quote: '38.50' },
        segments: [
          {
            index: 1,
            date: { value: '2026-02-30', quote: '2026-02-30' },
            origin: { value: '虹桥火车站', quote: '虹桥火车站' },
            destination: { value: '漕河泾开发区', quote: '' },
            amount: { value: '38.50', quote: '¥38.50' },
          },
        ],
      },
    }));
    const badField = await parseMaterial(pdfInput('bad-field.pdf'), readersFor(longTailItineraryDoc), LAYOUTS, { llm: llmFor(fake) });
    if (badField.outcome !== 'recognised') throw new Error('expected recognised');
    expect(badField.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['segment_field_unreadable.1.date', 'route_incomplete.1']));
    expect(badField.candidates.some((c) => c.key.startsWith('segments['))).toBe(false);
  });

  it('rejects whole leg block when seg.index is missing/non-integer or itineraryTotal is absent', async () => {
    // Missing and non-integer segment indexes must NOT default to idx + 1.
    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'ride_itinerary',
        segmentCount: { value: '2', quote: '2段行程' },
        itineraryTotal: { value: '68.50', quote: '总额 68.50 元' },
        segments: [
          {
            date: { value: '2026-06-15', quote: '2026-06-15' },
            origin: { value: '虹桥火车站', quote: '虹桥火车站' },
            destination: { value: '漕河泾开发区', quote: '漕河泾开发区' },
            amount: { value: '38.50', quote: '¥38.50' },
          },
          {
            index: 2.5,
            date: { value: '2026-06-15', quote: '2026-06-15' },
            origin: { value: '漕河泾开发区', quote: '漕河泾开发区' },
            destination: { value: '静安寺', quote: '静安寺' },
            amount: { value: '30.00', quote: '¥30.00' },
          },
        ],
      },
    }));

    const badIndex = await parseMaterial(pdfInput('bad-index.pdf'), readersFor(longTailItineraryDoc), LAYOUTS, { llm: llmFor(fake) });
    expect(badIndex).toMatchObject({ outcome: 'recognised', kind: 'ride_itinerary', tier: 'l2' });
    if (badIndex.outcome !== 'recognised') throw new Error('expected recognised');
    expect(badIndex.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['segment_index_unexpected.1', 'segment_index_unexpected.2']));
    expect(badIndex.candidates.some((c) => c.key.startsWith('segments['))).toBe(false);

    // Missing itineraryTotal must NOT bypass leg sum conservation.
    fake.setHandler(() => ({
      content: {
        kind: 'ride_itinerary',
        segmentCount: { value: '1', quote: '1段行程' },
        itineraryTotal: null,
        segments: [
          {
            index: 1,
            date: { value: '2026-06-15', quote: '2026-06-15' },
            origin: { value: '虹桥火车站', quote: '虹桥火车站' },
            destination: { value: '漕河泾开发区', quote: '漕河泾开发区' },
            amount: { value: '38.50', quote: '¥38.50' },
          },
        ],
      },
    }));

    const missingTotal = await parseMaterial(pdfInput('missing-total.pdf'), readersFor(longTailItineraryDoc), LAYOUTS, { llm: llmFor(fake) });
    expect(missingTotal).toMatchObject({ outcome: 'recognised', kind: 'ride_itinerary', tier: 'l2' });
    if (missingTotal.outcome !== 'recognised') throw new Error('expected recognised');
    expect(missingTotal.findings).toContainEqual(expect.objectContaining({ kind: 'validation', code: 'segment_total_missing' }));
    expect(missingTotal.missing).toContain('itineraryTotal');
    expect(missingTotal.candidates.some((c) => c.key.startsWith('segments['))).toBe(false);
  });

  it('refuses landmark-guessed city while allowing same-city municipal prefix derivation and rejecting cross-city single city', async () => {
    const noCityDoc = textLinesDoc([
      '畅行乘车凭证',
      '共3段 合计 100.00 元',
      '1 2026-06-15 虹桥火车站 -> 外滩金融中心 30.00',
      '2 2026-06-15 陆家嘴中心 -> 静安寺 30.00',
      '3 2026-06-16 上海市浦东新区张江 -> 上海市徐汇区漕河泾 40.00',
    ]);
    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'ride_itinerary',
        segmentCount: { value: '3', quote: '共3段' },
        itineraryTotal: { value: '100.00', quote: '合计 100.00 元' },
        segments: [
          {
            index: 1,
            date: { value: '2026-06-15', quote: '2026-06-15' },
            city: { value: '上海市', quote: '虹桥火车站' }, // landmark quote — MUST drop
            origin: { value: '虹桥火车站', quote: '虹桥火车站' },
            destination: { value: '外滩金融中心', quote: '外滩金融中心' },
            amount: { value: '30.00', quote: '30.00' },
          },
          {
            index: 2,
            date: { value: '2026-06-15', quote: '2026-06-15' },
            city: { value: '苏州市', quote: '苏州市' }, // hallucinated quote absent from doc text — MUST drop
            origin: { value: '陆家嘴中心', quote: '陆家嘴中心' },
            destination: { value: '静安寺', quote: '静安寺' },
            amount: { value: '30.00', quote: '30.00' },
          },
          {
            index: 3,
            date: { value: '2026-06-16', quote: '2026-06-16' },
            city: null, // both endpoints share explicit 上海市 prefix — derives 上海市
            origin: { value: '上海市浦东新区张江', quote: '上海市浦东新区张江' },
            destination: { value: '上海市徐汇区漕河泾', quote: '上海市徐汇区漕河泾' },
            amount: { value: '40.00', quote: '40.00' },
          },
        ],
      },
    }));

    const outcome = await parseMaterial(pdfInput('no-city.pdf'), readersFor(noCityDoc), LAYOUTS, { llm: llmFor(fake) });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    expect(outcome.findings).toEqual([]);
    const facts = factsOf(outcome);
    expect(facts.values['segments[0].city']).toBeUndefined();
    expect(facts.values['segments[1].city']).toBeUndefined();
    expect(facts.values['segments[2].city']).toBe('上海市');
    expect(outcome.candidates.find((c) => c.key === 'segments[2].city')?.evidence).toBe('derived');
  });

  it('unconditionally refuses L2 attempts to classify an unrecognised document as vat_invoice or rail_ticket', async () => {
    const nonInvoiceDoc = textLinesDoc(['某公司收款收据', '金额：500.00 元', '日期：2026-06-15']);
    fake = await startFakeOpenAiServer();

    for (const forbiddenKind of ['vat_invoice', 'rail_ticket'] as const) {
      fake.setHandler(() => ({
        content: {
          kind: forbiddenKind,
          invoiceNumber: { value: '26312000000000000001', quote: '26312000000000000001' },
          totalAmount: { value: '500.00', quote: '500.00' },
        },
      }));
      const outcome = await parseMaterial(pdfInput(`${forbiddenKind}.pdf`), readersFor(nonInvoiceDoc), LAYOUTS, { llm: llmFor(fake) });
      expect(outcome).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
    }
  });

  it('never calls L2 for clean L1-recognised documents', async () => {
    const cleanFolioDoc = textLinesDoc(['入住日期：2026-08-09', '离店日期：2026-08-12', '消费合计：1200.00']);
    fake = await startFakeOpenAiServer(() => ({ content: { kind: 'unknown' } }));

    const outcome = await parseMaterial(pdfInput('clean-folio.pdf'), readersFor(cleanFolioDoc), LAYOUTS, { llm: llmFor(fake) });
    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled' });
    expect(fake.requests).toHaveLength(0);
  });
});

async function makeSyntheticPng(): Promise<Uint8Array> {
  const buf = await sharp({
    create: { width: 120, height: 160, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .png()
    .toBuffer();
  return new Uint8Array(buf);
}

async function makeSyntheticScannedPdf(png: Uint8Array): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const embedded = await pdf.embedPng(png);
  const page = pdf.addPage([200, 260]);
  page.drawImage(embedded, { x: 20, y: 20, width: 160, height: 220 });
  return new Uint8Array(await pdf.save());
}

describe('L2 vision-model fallback for photographed & scanned 结账单', () => {
  it('routes photographed unrecognised 结账单 to vision_model using prepared JPEG bytes and marks ocrBacked', async () => {
    const png = await makeSyntheticPng();
    const unrecognisedPhotoDoc = textLinesDoc(['某某精选酒店', '到达 2026-08-09', '离开 2026-08-12', '合计 1140.00'], { mediaType: 'image' });

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'hotel_folio',
        hotelName: { value: '某某精选酒店', quote: '某某精选酒店' },
        guestName: { value: '张三', quote: '宾客：张三' },
        roomNumber: { value: '1208', quote: '房号 1208' },
        checkIn: { value: '2026-08-09', quote: '到达 2026-08-09' },
        checkOut: { value: '2026-08-12', quote: '离开 2026-08-12' },
        nights: { value: '3', quote: '3晚' },
        roomRate: { value: '380.00', quote: '380.00' },
        folioTotal: { value: '1140.00', quote: '合计 1140.00' },
        paidAmount: { value: '1140.00', quote: '实付 1140.00' },
      },
    }));

    const outcome = await parseMaterial(
      { materialId: 'm-photo', fileName: 'folio.png', mime: 'image/png', bytes: png },
      readersFor(unrecognisedPhotoDoc),
      LAYOUTS,
      { llm: llmFor(fake) },
    );

    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0]!;
    expect(req.model).toBe('qwen-vl-max');
    const promptText = req.messages.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n'))).join('\n');
    expect(promptText).toContain('实付金额');
    expect(promptText).toContain('押金/预授权');
    const userMsg = req.messages.find((m) => m.role === 'user');
    expect(Array.isArray(userMsg?.content)).toBe(true);
    const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
    const imagePart = parts.find((p) => p.type === 'image_url');
    expect(imagePart && imagePart.type === 'image_url' ? imagePart.image_url.url : '').toMatch(/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);

    expect(outcome).toMatchObject({
      outcome: 'recognised',
      kind: 'hotel_folio',
      layout: 'llm_fallback',
      tier: 'l2',
      ocrBacked: true,
      parserVersion: LLM_PROMPT_VERSION,
      missing: [],
      findings: [],
    });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    expect(outcome.candidates.every((c) => c.source === 'model:vision/qwen-vl-max')).toBe(true);
    expect(factsOf(outcome).values).toMatchObject({
      hotelName: '某某精选酒店',
      checkIn: '2026-08-09',
      checkOut: '2026-08-12',
      folioTotal: '1140.00',
    });
  });

  it('routes scanned image-only PDF to vision_model using rendered PNG pages', async () => {
    const png = await makeSyntheticPng();
    const scannedPdf = await makeSyntheticScannedPdf(png);
    const scannedDoc = textLinesDoc(['某某宾馆水单', '2026-08-09'], { mediaType: 'image', scanned: true });

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'hotel_folio',
        checkIn: { value: '2026-08-09', quote: '2026-08-09' },
        checkOut: { value: '2026-08-11', quote: '2026-08-11' },
        folioTotal: { value: '760.00', quote: '760.00' },
      },
    }));

    const outcome = await parseMaterial(
      { materialId: 'm-scan', fileName: 'scan-folio.pdf', mime: 'application/pdf', bytes: scannedPdf },
      readersFor(scannedDoc),
      LAYOUTS,
      { llm: llmFor(fake) },
    );

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.model).toBe('qwen-vl-max');
    const userMsg = fake.requests[0]?.messages.find((m) => m.role === 'user');
    const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
    const imagePart = parts.find((p) => p.type === 'image_url');
    expect(imagePart && imagePart.type === 'image_url' ? imagePart.image_url.url : '').toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);

    expect(outcome).toMatchObject({
      outcome: 'recognised',
      kind: 'hotel_folio',
      layout: 'llm_fallback',
      tier: 'l2',
      ocrBacked: true,
      missing: [],
    });
  });

  it('escalates L1-recognised photo folio with low key-field OCR score (< 0.90) and replaces broken L1 value authoritatively', async () => {
    const png = await makeSyntheticPng();
    // L1 reads checkIn as 2026-08-08 with low OCR confidence 0.72.
    const lowConfidenceDoc = textLinesDoc(['入住日期：2026-08-08', '离店日期：2026-08-12', '消费合计：1520.00'], {
      mediaType: 'image',
      scores: { 0: 0.72, 1: 0.96, 2: 0.98 },
    });

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'hotel_folio',
        checkIn: { value: '2026-08-09', quote: '入住日期：2026-08-09' },
        checkOut: { value: '2026-08-12', quote: '离店日期：2026-08-12' },
        folioTotal: { value: '1520.00', quote: '消费合计：1520.00' },
      },
    }));

    const outcome = await parseMaterial(
      { materialId: 'm-low', fileName: 'low-ocr.png', mime: 'image/png', bytes: png },
      readersFor(lowConfidenceDoc),
      LAYOUTS,
      { llm: llmFor(fake) },
    );

    expect(fake.requests).toHaveLength(1);
    expect(outcome).toMatchObject({
      outcome: 'recognised',
      kind: 'hotel_folio',
      layout: 'labelled',
      tier: 'l2',
      ocrBacked: true,
      missing: [],
      findings: [],
    });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    const facts = factsOf(outcome);
    // L2 candidate wins over broken L1 rule read (not shadowed by rank-0 L1 candidate).
    expect(facts.values['checkIn']).toBe('2026-08-09');
    expect(facts.origins['checkIn']).toBe('model');
    expect(facts.sources['checkIn']).toBe('model:vision/qwen-vl-max');
  });

  it('leaves blurry/absent hotel fields empty (宁缺毋猜) and flags reversed dates / nights mismatch / same-day advisory through L3', async () => {
    const png = await makeSyntheticPng();
    const photoDoc = textLinesDoc(['模糊水单'], { mediaType: 'image' });
    const fakeVision = async () => [{ mime: 'image/jpeg' as const, bytes: png }];

    // 1. Blurry checkOut omitted (null) -> missing: ['checkOut'], never guessed from nights.
    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'hotel_folio',
        checkIn: { value: '2026-08-09', quote: '入住：2026-08-09' },
        checkOut: null,
        nights: { value: '3', quote: '3晚' },
        folioTotal: { value: '1140.00', quote: '合计：1140.00' },
      },
    }));
    const blurry = await parseMaterial(
      { materialId: 'm-blur', fileName: 'blur.png', mime: 'image/png', bytes: png },
      readersFor(photoDoc),
      LAYOUTS,
      { llm: llmFor(fake), prepareVisionImages: fakeVision },
    );
    expect(blurry).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', tier: 'l2', missing: ['checkOut'], findings: [] });

    // 2. Reversed dates (checkOut < checkIn) + nights mismatch -> validation findings.
    fake.setHandler(() => ({
      content: {
        kind: 'hotel_folio',
        checkIn: { value: '2026-08-13', quote: '2026-08-13' },
        checkOut: { value: '2026-08-11', quote: '2026-08-11' },
        nights: { value: '2', quote: '2晚' },
        folioTotal: { value: '760.00', quote: '760.00' },
      },
    }));
    const reversed = await parseMaterial(
      { materialId: 'm-rev', fileName: 'rev.png', mime: 'image/png', bytes: png },
      readersFor(photoDoc),
      LAYOUTS,
      { llm: llmFor(fake), prepareVisionImages: fakeVision },
    );
    if (reversed.outcome !== 'recognised') throw new Error('expected recognised');
    expect(reversed.findings.map((f) => ({ kind: f.kind, code: f.code }))).toEqual([
      { kind: 'validation', code: 'dates_reversed' },
      { kind: 'validation', code: 'nights_mismatch' },
    ]);

    // 3. Same-day stay -> advisory only.
    fake.setHandler(() => ({
      content: {
        kind: 'hotel_folio',
        checkIn: { value: '2026-08-10', quote: '2026-08-10' },
        checkOut: { value: '2026-08-10', quote: '2026-08-10' },
        folioTotal: { value: '380.00', quote: '380.00' },
      },
    }));
    const sameDay = await parseMaterial(
      { materialId: 'm-same', fileName: 'same.png', mime: 'image/png', bytes: png },
      readersFor(photoDoc),
      LAYOUTS,
      { llm: llmFor(fake), prepareVisionImages: fakeVision },
    );
    if (sameDay.outcome !== 'recognised') throw new Error('expected recognised');
    expect(sameDay.findings).toEqual([expect.objectContaining({ kind: 'advisory', code: 'same_day_stay' })]);
  });

  it('escalates L1 missing-required and L1 validation-failure folios and rescues them cleanly', async () => {
    // Trigger 2: L1 recognises labelled folio, but checkOut value is an unreadable token -> missing: ['checkOut'].
    const missingCheckOutDoc = textLinesDoc(['入住日期：2026-08-09', '离店日期：不详', '消费合计：1140.00']);
    // Trigger 3: L1 recognises labelled folio, but dates are reversed -> validation finding `dates_reversed`.
    const reversedL1Doc = textLinesDoc(['入住日期：2026-08-13', '离店日期：2026-08-09', '消费合计：1140.00']);

    fake = await startFakeOpenAiServer(() => ({
      content: {
        kind: 'hotel_folio',
        checkIn: { value: '2026-08-09', quote: '入住日期：2026-08-09' },
        checkOut: { value: '2026-08-12', quote: '离店日期：2026-08-12' },
        folioTotal: { value: '1140.00', quote: '消费合计：1140.00' },
      },
    }));

    const rescuedMissing = await parseMaterial(pdfInput('missing.pdf'), readersFor(missingCheckOutDoc), LAYOUTS, { llm: llmFor(fake) });
    expect(rescuedMissing).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled', tier: 'l2', missing: [], findings: [] });

    const rescuedValidation = await parseMaterial(pdfInput('reversed.pdf'), readersFor(reversedL1Doc), LAYOUTS, { llm: llmFor(fake) });
    expect(rescuedValidation).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled', tier: 'l2', missing: [], findings: [] });
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests.every((r) => r.model === 'qwen-plus')).toBe(true);
  });
});

describe('L2 graceful degradation', () => {
  const unrecognisedDoc = textLinesDoc(['未知出行单据', '总额 50.00 元']);

  it('degrades cleanly to the L1 outcome when unconfigured, timed out, rate-limited, erroring, or returning malformed JSON', async () => {
    // 1. Unconfigured
    const unconfigured = await parseMaterial(pdfInput('u.pdf'), readersFor(unrecognisedDoc), LAYOUTS, { llm: null });
    expect(unconfigured).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

    fake = await startFakeOpenAiServer();

    // 2. HTTP 429 rate-limited
    fake.setHandler(() => ({ status: 429, json: { error: { message: 'rate limited' } } }));
    expect(await parseMaterial(pdfInput('429.pdf'), readersFor(unrecognisedDoc), LAYOUTS, { llm: llmFor(fake) })).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

    // 3. HTTP 500 server error
    fake.setHandler(() => ({ status: 500, json: { error: { message: 'internal error' } } }));
    expect(await parseMaterial(pdfInput('500.pdf'), readersFor(unrecognisedDoc), LAYOUTS, { llm: llmFor(fake) })).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

    // 4. Non-JSON HTML gateway error
    fake.setHandler(() => ({ status: 200, text: '<html>bad gateway</html>' }));
    expect(await parseMaterial(pdfInput('html.pdf'), readersFor(unrecognisedDoc), LAYOUTS, { llm: llmFor(fake) })).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

    // 5. Malformed JSON in assistant message content
    fake.setHandler(() => ({ content: '{broken json' }));
    expect(await parseMaterial(pdfInput('bad-json.pdf'), readersFor(unrecognisedDoc), LAYOUTS, { llm: llmFor(fake) })).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

    // 6. Per-request timeout
    fake.setHandler(() => ({ hang: true }));
    expect(await parseMaterial(pdfInput('timeout.pdf'), readersFor(unrecognisedDoc), LAYOUTS, { llm: llmFor(fake, { timeoutMs: 80 }) })).toMatchObject({
      outcome: 'unrecognised',
      reason: 'no_layout',
    });

    // 7. Missing model for requested modality degrades without making an HTTP call
    const before = fake.requests.length;
    expect(await parseMaterial(pdfInput('no-text-model.pdf'), readersFor(unrecognisedDoc), LAYOUTS, { llm: llmFor(fake, { textModel: '' }) })).toMatchObject({
      outcome: 'unrecognised',
      reason: 'no_layout',
    });
    expect(fake.requests.length).toBe(before);
  });
});
