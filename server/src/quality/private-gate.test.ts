import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalise, type ParseDoc, type TextObservation } from '../parse/doc';
import type { ParseOutcome } from '../parse/dispatch';
import { LAYOUTS } from '../parse/layouts';
import type { LlmConfig } from '../parse/llm-config';
import { parseMaterial, type ParseInput } from '../parse/material';
import { ocrLoaded } from '../parse/ocr';
import type { DocReaders } from '../parse/readers';
import { startFakeOpenAiServer, type FakeOpenAiServer } from '../parse/testing/fake-openai';
import { REQUIRED_EXPECTATIONS, runPrivateGate, THRESHOLDS, type CorpusParser } from './private-gate';

// Slice 16 (#196): `pnpm test:private` gates parser accuracy on the private corpus. These tests build a throwaway
// corpus with a fake parser, so they never need the real samples.

let root: string;
let fakeServer: FakeOpenAiServer | null = null;
const LLM_ENV_KEYS = ['BAOX_LLM_BASE_URL', 'BAOX_LLM_API_KEY', 'BAOX_LLM_TEXT_MODEL', 'BAOX_LLM_VISION_MODEL', 'BAOX_LLM_TIMEOUT_MS', 'BAOX_LLM_CONCURRENCY'] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'baox-private-corpus-'));
  savedEnv = Object.fromEntries(LLM_ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of LLM_ENV_KEYS) delete process.env[k];
});
afterEach(async () => {
  await fakeServer?.close();
  fakeServer = null;
  for (const k of LLM_ENV_KEYS) {
    const prev = savedEnv[k];
    if (prev === undefined) delete process.env[k];
    else process.env[k] = prev;
  }
  rmSync(root, { recursive: true, force: true });
});

async function makeTextPdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  lines.forEach((line, index) => {
    page.drawText(line, { x: 40, y: 780 - index * 24, size: 12, font });
  });
  return doc.save();
}

function putBytes(relativePath: string, bytes: Uint8Array) {
  const path = join(root, relativePath);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

const SECRET_FILE = 'zz-secret-name-4711';
const SECRET_VALUES = ['SecretSeller-9931', '8827.33', 'WrongValue-5512', 'ExtractedOnly-6620'];

function put(relativePath: string, content = 'bytes') {
  const path = join(root, relativePath);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function expectFields(relativePath: string, fields: Record<string, string>) {
  put(`${relativePath}.expected.json`, JSON.stringify(fields));
}

// The fake reads what to return from the file content, so each sample decides its own outcome.
const fakeParser: CorpusParser = async (input: ParseInput): Promise<ParseOutcome> => {
  const spec = JSON.parse(new TextDecoder().decode(input.bytes)) as {
    kind?: string;
    layout?: string;
    tier?: 'l1' | 'l2';
    missing?: string[];
    findings?: { kind: 'validation' | 'advisory'; code: string; message: string }[];
    values?: Record<string, string>;
    source?: string;
    extra?: { key: string; value: string; source: string }[];
    outcome?: string;
    delayMs?: number;
  };
  if (spec.delayMs && spec.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, spec.delayMs));
  if (spec.outcome === 'unrecognised') return { outcome: 'unrecognised', reason: 'no_layout' };
  const kind = spec.kind as 'vat_invoice';
  const source = spec.source ?? (spec.tier === 'l2' ? 'model:vision/fake-vl' : `rule:${spec.kind}/${spec.layout}`);
  const extra = (spec.extra ?? []).map((c) => ({ ...c, parserVersion: '1', evidence: 'ok' as never, refs: [] }));
  return {
    outcome: 'recognised',
    kind,
    layout: spec.layout ?? '',
    parserVersion: '1',
    kindLabel: 'x',
    findings: spec.findings ?? [],
    missing: spec.missing ?? [],
    ...(spec.tier ? { tier: spec.tier } : {}),
    candidates: [...Object.entries(spec.values ?? {}).map(([key, value]) => ({ key, value, source, parserVersion: '1', evidence: 'ok' as never, refs: [] })), ...extra],
  };
};

const sample = (kind: string, layout: string, values: Record<string, string>) => JSON.stringify({ kind, layout, values });

async function run(corpus: string | undefined) {
  const lines: string[] = [];
  const code = await runPrivateGate(corpus, { parse: fakeParser, out: (line) => lines.push(line) });
  return { code, report: lines.join('\n') };
}

describe('pnpm test:private (#196)', () => {
  it('prints per-layout, per-field accuracy and exits non-zero when a field falls below its threshold', async () => {
    const good = sample('vat_invoice', 'einvoice', { sellerName: SECRET_VALUES[0]!, totalAmount: SECRET_VALUES[1]!, buyerName: SECRET_VALUES[3]! });
    put(`vat_invoice/einvoice/${SECRET_FILE}-1.pdf`, good);
    expectFields(`vat_invoice/einvoice/${SECRET_FILE}-1.pdf`, { sellerName: SECRET_VALUES[0]!, totalAmount: SECRET_VALUES[1]! });
    put(`vat_invoice/einvoice/${SECRET_FILE}-2.pdf`, good);
    expectFields(`vat_invoice/einvoice/${SECRET_FILE}-2.pdf`, { sellerName: SECRET_VALUES[2]!, totalAmount: SECRET_VALUES[1]! });

    const { code, report } = await run(root);

    expect(report).toMatch(/vat_invoice\/einvoice\s+pdf\s+sellerName\s+1\/2\s+50\.0%\s+>= 100\.0%\s+FAIL/);
    expect(report).toMatch(/vat_invoice\/einvoice\s+pdf\s+totalAmount\s+2\/2\s+100\.0%\s+>= 100\.0%\s+ok/);
    expect(code).toBe(1);
  });

  it('exits 0 when every layout, field and recognition rate meets its threshold', async () => {
    put('taxi_receipt/machine_printed/a.jpg', sample('taxi_receipt', 'machine_printed', { invoiceNumber: '1' }));
    expectFields('taxi_receipt/machine_printed/a.jpg', { invoiceNumber: '1' });
    put('unrecognised/b.pdf', JSON.stringify({ outcome: 'unrecognised' }));

    const { code, report } = await run(root);

    expect(report).toMatch(/taxi_receipt\/machine_printed\s+image\s+invoiceNumber\s+1\/1\s+100\.0%\s+>= 98\.0%\s+ok/);
    expect(report).toMatch(/unrecognised\s+pdf\s+\(recognition\)\s+1\/1\s+100\.0%\s+>= 100\.0%\s+ok/);
    expect(code).toBe(0);
  });

  it('fails a layout whose samples land in another layout, even without field expectations', async () => {
    put('rail_ticket/12306/a.pdf', sample('vat_invoice', 'einvoice', {}));

    const { code, report } = await run(root);

    expect(report).toMatch(/rail_ticket\/12306\s+pdf\s+\(recognition\)\s+0\/1\s+0\.0%\s+>= 100\.0%\s+FAIL/);
    expect(code).toBe(1);
  });

  // #199: the gate scores only what a sidecar declares, so an undeclared field is a field it cannot see — 8 of 10 real
  // 全电发票 (fully-digitalised VAT e-invoice) faces had their item table unread while this report was all green.
  it('fails a sample that does not declare every expectation its layout requires', async () => {
    const values = { invoiceNumber: '26312000000104412931', issueDate: '2026-08-18', itemName: '*交通运输服务*客运服务费', netAmount: '31.55', taxAmount: '0.95', totalAmount: '32.50' };
    put('vat_invoice/einvoice/declared.pdf', sample('vat_invoice', 'einvoice', values));
    expectFields('vat_invoice/einvoice/declared.pdf', values);
    put('vat_invoice/einvoice/silent.pdf', sample('vat_invoice', 'einvoice', values));
    // Every field it does declare is read right, and it still fails: what it leaves out is the point.
    expectFields('vat_invoice/einvoice/silent.pdf', { invoiceNumber: values.invoiceNumber, issueDate: values.issueDate, totalAmount: values.totalAmount });

    const { code, report } = await run(root);

    expect(report).toMatch(/vat_invoice\/einvoice\s+pdf\s+\(expectations\)\s+1\/2\s+50\.0%\s+>= 100\.0%\s+FAIL/);
    expect(report).toMatch(/vat_invoice\/einvoice\s+pdf\s+totalAmount\s+2\/2\s+100\.0%\s+>= 100\.0%\s+ok/);
    expect(code).toBe(1);
  });

  // #311: the gate scores the value `factsOf` reads, the one the inventory view shows — not its own pick of candidates —
  // but only when the layout itself supplied it (docs/agents/private-corpus.md: the score is the layout's read).
  it('scores the layout\'s read: the face over the QR, a QR-only value as unread, and a layout reading a key two ways as wrong', async () => {
    const qr = 'rule:vat_invoice/einvoice_qr';
    put(
      'vat_invoice/einvoice/a.pdf',
      JSON.stringify({
        kind: 'vat_invoice',
        layout: 'einvoice',
        values: { totalAmount: '32.50' },
        extra: [
          { key: 'totalAmount', value: '99.00', source: qr },
          { key: 'issueDate', value: '2026-08-18', source: qr },
          { key: 'sellerName', value: 'A', source: 'rule:vat_invoice/einvoice' },
          { key: 'sellerName', value: 'B', source: 'rule:vat_invoice/einvoice.derived' },
        ],
      }),
    );
    expectFields('vat_invoice/einvoice/a.pdf', { totalAmount: '32.50', issueDate: '2026-08-18', sellerName: 'A' });

    const { report } = await run(root);

    expect(report).toMatch(/vat_invoice\/einvoice\s+pdf\s+totalAmount\s+1\/1\s+100\.0%/);
    // The QR filled issueDate where the face read nothing: shown in the UI, but not a read of the face rules.
    expect(report).toMatch(/vat_invoice\/einvoice\s+pdf\s+issueDate\s+0\/1\s+0\.0%/);
    expect(report).toMatch(/vat_invoice\/einvoice\s+pdf\s+sellerName\s+0\/1\s+0\.0%/);
  });

  it('requires the item table fields of a 全电发票 to be written down', () => {
    expect(REQUIRED_EXPECTATIONS['vat_invoice/einvoice']).toEqual(['invoiceNumber', 'issueDate', 'itemName', 'netAmount', 'taxAmount', 'totalAmount']);
  });

  it('requires a 滴滴 行程单 sample to write down its header and the city of its first leg, the same as 高德 (#449)', () => {
    expect(REQUIRED_EXPECTATIONS['ride_itinerary/didi']).toEqual(['applyDate', 'segmentCount', 'itineraryTotal', 'segments[0].city']);
  });

  it('requires a 通用 行程单 sample to write down its header and first leg expectations like baidu/ruqi', async () => {
    expect(REQUIRED_EXPECTATIONS['ride_itinerary/generic']).toEqual([
      'applyDate',
      'segmentCount',
      'itineraryTotal',
      'segments[0].date',
      'segments[0].city',
      'segments[0].origin',
      'segments[0].destination',
      'segments[0].amount',
    ]);

    const full = {
      applyDate: '2026-08-11',
      segmentCount: '1',
      itineraryTotal: '38.40',
      'segments[0].date': '2026-08-11',
      'segments[0].city': '上海市',
      'segments[0].origin': '浦东机场',
      'segments[0].destination': '张江',
      'segments[0].amount': '38.40',
    };
    put('ride_itinerary/generic/complete.pdf', sample('ride_itinerary', 'generic', full));
    expectFields('ride_itinerary/generic/complete.pdf', full);
    put('ride_itinerary/generic/incomplete.pdf', sample('ride_itinerary', 'generic', full));
    expectFields('ride_itinerary/generic/incomplete.pdf', { itineraryTotal: '38.40' });

    const { code, report } = await run(root);
    expect(report).toMatch(/ride_itinerary\/generic\s+pdf\s+\(expectations\)\s+1\/2\s+50\.0%\s+>= 100\.0%\s+FAIL/);
    expect(code).toBe(1);
  });

  it('skips cleanly (exit 0) when BAOX_PRIVATE_CORPUS is unset', async () => {
    const { code, report } = await run(undefined);
    expect(code).toBe(0);
    expect(report).toContain('skipped');
  });

  it('never prints a field value, a file name or a path', async () => {
    put(`vat_invoice/einvoice/${SECRET_FILE}.pdf`, sample('vat_invoice', 'einvoice', { sellerName: SECRET_VALUES[3]!, totalAmount: SECRET_VALUES[1]! }));
    expectFields(`vat_invoice/einvoice/${SECRET_FILE}.pdf`, { sellerName: SECRET_VALUES[2]!, totalAmount: SECRET_VALUES[1]! });
    put(`${SECRET_FILE}-stray.pdf`, 'not json');
    put(`unrecognised/${SECRET_FILE}.png`, sample('vat_invoice', 'einvoice', { sellerName: SECRET_VALUES[0]! }));

    const { report } = await run(root);

    expect(report.length).toBeGreaterThan(0);
    expect(report).not.toContain(SECRET_FILE);
    expect(report).not.toContain(root);
    expect(report).not.toContain(tmpdir());
    for (const value of SECRET_VALUES) expect(report).not.toContain(value);
  });

  it('records a threshold for every medium', () => {
    expect(THRESHOLDS.pdf).toEqual({ recognition: 1, field: 1 });
    expect(THRESHOLDS.image).toEqual({ recognition: 0.98, field: 0.98 });
  });

  it('reports L1 local hit rate separately from L1+L2 combined recognition and handles llm_fallback rescues (#485)', async () => {
    // 1 clean L1 hit + 1 L2 rescue (llm_fallback) under hotel_folio/labelled on image.
    put('hotel_folio/labelled/l1-ok.jpg', sample('hotel_folio', 'labelled', { checkIn: '2026-08-09', checkOut: '2026-08-12' }));
    expectFields('hotel_folio/labelled/l1-ok.jpg', { checkIn: '2026-08-09', checkOut: '2026-08-12' });
    put(
      'hotel_folio/labelled/l2-rescue.jpg',
      JSON.stringify({ kind: 'hotel_folio', layout: 'llm_fallback', tier: 'l2', values: { checkIn: '2026-08-15', checkOut: '2026-08-18' } }),
    );
    expectFields('hotel_folio/labelled/l2-rescue.jpg', { checkIn: '2026-08-15', checkOut: '2026-08-18' });

    // An L2 outcome whose kind does NOT match the corpus group still fails recognition as other layout.
    put(
      'ride_itinerary/generic/wrong-kind.pdf',
      JSON.stringify({ kind: 'hotel_folio', layout: 'llm_fallback', tier: 'l2', values: {} }),
    );

    // An incomplete L1 outcome (missing required slot, no L2 rescue) is not a clean L1 hit.
    put(
      'payment_screenshot/labelled/missing.png',
      JSON.stringify({ kind: 'payment_screenshot', layout: 'labelled', missing: ['payDate'], values: { amount: '320.00' } }),
    );

    const { code, report } = await run(root);

    expect(report).toMatch(/hotel_folio\/labelled\s+image\s+\(l1-hit-rate\)\s+1\/2\s+50\.0%\s+-\s+info/);
    expect(report).toMatch(/hotel_folio\/labelled\s+image\s+\(recognition\)\s+2\/2\s+100\.0%\s+>= 98\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    expect(report).toMatch(/ride_itinerary\/generic\s+pdf\s+\(l1-hit-rate\)\s+0\/1\s+0\.0%\s+-\s+info/);
    expect(report).toMatch(/ride_itinerary\/generic\s+pdf\s+\(recognition\)\s+0\/1\s+0\.0%\s+>= 100\.0%\s+FAIL\s+0\/1\s+0\.0%\s+0/);
    expect(report).toMatch(/payment_screenshot\/labelled\s+image\s+\(l1-hit-rate\)\s+0\/1\s+0\.0%\s+-\s+info/);
    expect(report).toMatch(/payment_screenshot\/labelled\s+image\s+\(recognition\)\s+1\/1\s+100\.0%\s+>= 98\.0%\s+ok\s+0\/1\s+0\.0%\s+0/);
    expect(code).toBe(1);
  });

  it('distinguishes L1 deterministic reads from model:* reads per field while keeping QR-only unread and floors strict (#485)', async () => {
    // Mixed hotel_folio/labelled images: 1 L1 hit + 1 L2 rescue (model:vision/*) both right.
    put('hotel_folio/labelled/l1.jpg', sample('hotel_folio', 'labelled', { checkIn: '2026-08-09', checkOut: '2026-08-12' }));
    expectFields('hotel_folio/labelled/l1.jpg', { checkIn: '2026-08-09', checkOut: '2026-08-12' });
    put(
      'hotel_folio/labelled/l2.jpg',
      JSON.stringify({ kind: 'hotel_folio', layout: 'labelled', tier: 'l2', values: { checkIn: '2026-08-15', checkOut: '2026-08-18' } }),
    );
    expectFields('hotel_folio/labelled/l2.jpg', { checkIn: '2026-08-15', checkOut: '2026-08-18' });

    // Anchored vat_invoice photo repaired by L2: totalAmount from model:vision/* counts as L2 hit,
    // while issueDate supplied ONLY by QR (origin 'other') STILL scores as unread (0/1).
    put(
      'vat_invoice/einvoice/qr-plus-l2.jpg',
      JSON.stringify({
        kind: 'vat_invoice',
        layout: 'einvoice',
        tier: 'l2',
        values: { totalAmount: '128.00' },
        extra: [{ key: 'issueDate', value: '2026-08-18', source: 'rule:vat_invoice/einvoice_qr' }],
      }),
    );
    expectFields('vat_invoice/einvoice/qr-plus-l2.jpg', { totalAmount: '128.00', issueDate: '2026-08-18' });

    // PDF text-layer floor stays 100%: an L2 misread fails the PDF field gate.
    put(
      'ride_itinerary/generic/bad-l2.pdf',
      JSON.stringify({
        kind: 'ride_itinerary',
        layout: 'llm_fallback',
        tier: 'l2',
        source: 'model:text/fake-text',
        values: { itineraryTotal: '99.00' },
      }),
    );
    expectFields('ride_itinerary/generic/bad-l2.pdf', { itineraryTotal: '38.40' });

    const { code, report } = await run(root);

    // Combined 2/2 (100% ok), L1-only 1/2 (50.0%), L2 hits = 1.
    expect(report).toMatch(/hotel_folio\/labelled\s+image\s+checkIn\s+2\/2\s+100\.0%\s+>= 98\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    expect(report).toMatch(/hotel_folio\/labelled\s+image\s+checkOut\s+2\/2\s+100\.0%\s+>= 98\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    // Model read counts in combined (1/1) with 0/1 L1 and 1 L2; QR-only stays 0/1 FAIL.
    expect(report).toMatch(/vat_invoice\/einvoice\s+image\s+totalAmount\s+1\/1\s+100\.0%\s+>= 98\.0%\s+ok\s+0\/1\s+0\.0%\s+1/);
    expect(report).toMatch(/vat_invoice\/einvoice\s+image\s+issueDate\s+0\/1\s+0\.0%\s+>= 98\.0%\s+FAIL\s+0\/1\s+0\.0%\s+0/);
    // PDF 100% floor strictly enforced on L2 misread.
    expect(report).toMatch(/ride_itinerary\/generic\s+pdf\s+itineraryTotal\s+0\/1\s+0\.0%\s+>= 100\.0%\s+FAIL\s+0\/1\s+0\.0%\s+0/);
    expect(code).toBe(1);
  });

  it('reports average per-material latency per group and an overall summary across groups (#485)', async () => {
    // Group 1: ride_itinerary/generic pdf — 1 instant L1 hit with all required expectations.
    const fastGeneric = {
      applyDate: '2026-08-11',
      segmentCount: '1',
      itineraryTotal: '38.40',
      'segments[0].date': '2026-08-10',
      'segments[0].city': '上海市',
      'segments[0].origin': '虹桥火车站',
      'segments[0].destination': '徐家汇',
      'segments[0].amount': '38.40',
    };
    put('ride_itinerary/generic/fast.pdf', sample('ride_itinerary', 'generic', fastGeneric));
    expectFields('ride_itinerary/generic/fast.pdf', fastGeneric);

    // Group 2: hotel_folio/labelled image — 1 instant L1 hit + 1 delayed (~30ms) L2 rescue.
    put('hotel_folio/labelled/l1.jpg', sample('hotel_folio', 'labelled', { checkIn: '2026-08-09', checkOut: '2026-08-12' }));
    expectFields('hotel_folio/labelled/l1.jpg', { checkIn: '2026-08-09', checkOut: '2026-08-12' });
    put(
      'hotel_folio/labelled/l2-slow.jpg',
      JSON.stringify({
        kind: 'hotel_folio',
        layout: 'llm_fallback',
        tier: 'l2',
        delayMs: 30,
        values: { checkIn: '2026-08-15', checkOut: '2026-08-18' },
      }),
    );
    expectFields('hotel_folio/labelled/l2-slow.jpg', { checkIn: '2026-08-15', checkOut: '2026-08-18' });

    const { code, report } = await run(root);

    expect(code).toBe(0);
    // Per-group average latency rows.
    const pdfLatency = /ride_itinerary\/generic\s+pdf\s+\(avg-latency-ms\)\s+-\s+(\d+\.\d)ms\s+-\s+info/.exec(report);
    const imgLatency = /hotel_folio\/labelled\s+image\s+\(avg-latency-ms\)\s+-\s+(\d+\.\d)ms\s+-\s+info/.exec(report);
    expect(pdfLatency).not.toBeNull();
    expect(imgLatency).not.toBeNull();
    // Average across 2 images with one 30ms delay should be noticeably > 10ms.
    expect(Number(imgLatency![1])).toBeGreaterThanOrEqual(10);

    // Overall summary across all 3 files (2 L1 hits, 1 L2 rescue; 12 fields total: 10 L1, 2 L2).
    expect(report).toMatch(/\(summary\)\s+all\s+\(l1-hit-rate\)\s+2\/3\s+66\.7%\s+-\s+info/);
    expect(report).toMatch(/\(summary\)\s+all\s+\(recognition\)\s+3\/3\s+100\.0%\s+-\s+info\s+2\/3\s+66\.7%\s+1/);
    expect(report).toMatch(/\(summary\)\s+all\s+\(fields\)\s+12\/12\s+100\.0%\s+-\s+info\s+10\/12\s+83\.3%\s+2/);
    const summaryLatency = /\(summary\)\s+all\s+\(avg-latency-ms\)\s+-\s+(\d+\.\d)ms\s+-\s+info/.exec(report);
    expect(summaryLatency).not.toBeNull();
    expect(Number(summaryLatency![1])).toBeGreaterThanOrEqual(8);
  });

  it('omits summary rows cleanly on an empty corpus without NaN metrics (#485)', async () => {
    const { code, report } = await run(root);
    expect(code).toBe(0);
    expect(report).toContain('no samples found');
    expect(report).not.toContain('(summary)');
    expect(report).not.toContain('NaN');
  });

  it('wires llmConfigFromEnv into productionParser for L1-only and L1+L2 runs against the fake OpenAI server (#485)', async () => {
    fakeServer = await startFakeOpenAiServer(async () => ({
      delayMs: 25,
      content: {
        kind: 'hotel_folio',
        checkIn: { value: '2026-08-15', quote: 'In 2026-08-15' },
        checkOut: { value: '2026-08-18', quote: 'Out 2026-08-18' },
        folioTotal: { value: '920.00', quote: 'Sum 920.00' },
      },
    }));

    const l1Pdf = await makeTextPdf(['Check-in: 2026-08-09', 'Check-out: 2026-08-12', 'Total: 680.00']);
    const l2Pdf = await makeTextPdf(['Independent Inn Stay Record', 'In 2026-08-15', 'Out 2026-08-18', 'Sum 920.00']);
    putBytes('hotel_folio/labelled/standard.pdf', l1Pdf);
    expectFields('hotel_folio/labelled/standard.pdf', { checkIn: '2026-08-09', checkOut: '2026-08-12', folioTotal: '680.00' });
    putBytes('hotel_folio/labelled/longtail.pdf', l2Pdf);
    expectFields('hotel_folio/labelled/longtail.pdf', { checkIn: '2026-08-15', checkOut: '2026-08-18', folioTotal: '920.00' });

    const loadedBefore = ocrLoaded();

    // 1. Env unset: productionParser runs L1-only (0 HTTP calls, longtail stays unrecognised).
    const l1OnlyLines: string[] = [];
    const l1OnlyCode = await runPrivateGate(root, { out: (line) => l1OnlyLines.push(line) });
    const l1OnlyReport = l1OnlyLines.join('\n');
    expect(fakeServer.requests).toHaveLength(0);
    expect(l1OnlyCode).toBe(1);
    expect(l1OnlyReport).toMatch(/hotel_folio\/labelled\s+pdf\s+\(l1-hit-rate\)\s+1\/2\s+50\.0%\s+-\s+info/);
    expect(l1OnlyReport).toMatch(/hotel_folio\/labelled\s+pdf\s+\(recognition\)\s+1\/2\s+50\.0%\s+>= 100\.0%\s+FAIL\s+1\/2\s+50\.0%\s+0/);

    // 2. BAOX_LLM_* configured: productionParser escalates ONLY longtail.pdf to fake OpenAI server.
    process.env['BAOX_LLM_BASE_URL'] = fakeServer.baseUrl;
    process.env['BAOX_LLM_API_KEY'] = 'test-key';
    process.env['BAOX_LLM_TEXT_MODEL'] = 'fake-text-model';

    const combinedLines: string[] = [];
    const combinedCode = await runPrivateGate(root, { out: (line) => combinedLines.push(line) });
    const combinedReport = combinedLines.join('\n');

    expect(fakeServer.requests).toHaveLength(1);
    expect(fakeServer.requests[0]?.model).toBe('fake-text-model');
    expect(combinedCode).toBe(0);
    expect(combinedReport).toMatch(/hotel_folio\/labelled\s+pdf\s+\(l1-hit-rate\)\s+1\/2\s+50\.0%\s+-\s+info/);
    expect(combinedReport).toMatch(/hotel_folio\/labelled\s+pdf\s+\(recognition\)\s+2\/2\s+100\.0%\s+>= 100\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    expect(combinedReport).toMatch(/hotel_folio\/labelled\s+pdf\s+checkIn\s+2\/2\s+100\.0%\s+>= 100\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    expect(combinedReport).toMatch(/hotel_folio\/labelled\s+pdf\s+checkOut\s+2\/2\s+100\.0%\s+>= 100\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    expect(combinedReport).toMatch(/hotel_folio\/labelled\s+pdf\s+folioTotal\s+2\/2\s+100\.0%\s+>= 100\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    const latencyMatch = /hotel_folio\/labelled\s+pdf\s+\(avg-latency-ms\)\s+-\s+(\d+\.\d)ms\s+-\s+info/.exec(combinedReport);
    expect(latencyMatch).not.toBeNull();
    expect(Number(latencyMatch![1])).toBeGreaterThanOrEqual(10);
    // Clean text-layer PDFs never load the OCR engine.
    expect(ocrLoaded()).toBe(loadedBefore);
  });

  it('scores multi-medium L1+L2 runs through real parseMaterial against the fake OpenAI server (#485)', async () => {
    const obs = (id: string, x: number, y: number, raw: string, score?: number): TextObservation => ({
      id,
      page: 1,
      x,
      y,
      width: Math.max(12, raw.length * 7),
      height: 12,
      text: normalise(raw),
      raw,
      ...(score !== undefined ? { score } : {}),
    });

    const docsByTag = new Map<string, ParseDoc>([
      [
        'l1-itinerary',
        {
          mediaType: 'pdf',
          pageCount: 1,
          codes: [],
          observations: [
            obs('p1.1', 200, 780, '出行行程单'),
            obs('p1.1b', 40, 760, '申请日期：2026-08-11'),
            obs('p1.2', 40, 740, '共计1笔行程，合计38.40元'),
            obs('p1.3', 40, 700, '序号'),
            obs('p1.4', 100, 700, '上车时间'),
            obs('p1.5', 250, 700, '城市'),
            obs('p1.6', 320, 700, '起点'),
            obs('p1.7', 420, 700, '终点'),
            obs('p1.8', 520, 700, '金额'),
            obs('p1.9', 40, 670, '1'),
            obs('p1.10', 100, 670, '2026-08-10 09:15'),
            obs('p1.11', 250, 670, '上海市'),
            obs('p1.12', 320, 670, '虹桥火车站'),
            obs('p1.13', 420, 670, '徐家汇'),
            obs('p1.14', 520, 670, '38.40'),
          ],
        },
      ],
      [
        'l2-itinerary',
        {
          mediaType: 'pdf',
          pageCount: 1,
          codes: [],
          observations: [obs('p1.1', 40, 760, '小众平台出行明细 2026-08-11 上海市 人民广场 到 陆家嘴 车费 42.50 共1笔')],
        },
      ],
      [
        'l1-folio-photo',
        {
          mediaType: 'image',
          pageCount: 1,
          codes: [],
          observations: [
            obs('p1.1', 40, 780, '入住日期：2026-08-09', 0.99),
            obs('p1.2', 40, 740, '离店日期：2026-08-12', 0.99),
            obs('p1.3', 40, 700, '消费合计：880.00', 0.99),
          ],
        },
      ],
      [
        'l2-folio-low-ocr',
        {
          mediaType: 'image',
          pageCount: 1,
          codes: [],
          observations: [
            // Low OCR score (< 0.90) on key date triggers automatic vision escalation.
            obs('p1.1', 40, 780, '入住日期：2026-08-03', 0.72),
            obs('p1.2', 40, 740, '离店日期：2026-08-18', 0.98),
            obs('p1.3', 40, 700, '消费合计：920.00', 0.98),
          ],
        },
      ],
      [
        'unrecognised-misc',
        {
          mediaType: 'pdf',
          pageCount: 1,
          codes: [],
          observations: [obs('p1.1', 40, 760, '普通备忘录：下午三点开会')],
        },
      ],
    ]);

    fakeServer = await startFakeOpenAiServer(async (req) => {
      if (req.model === 'fake-vision') {
        return {
          delayMs: 25,
          content: {
            kind: 'hotel_folio',
            checkIn: { value: '2026-08-15', quote: '入住日期：2026-08-15' },
            checkOut: { value: '2026-08-18', quote: '离店日期：2026-08-18' },
            folioTotal: { value: '920.00', quote: '消费合计：920.00' },
          },
        };
      }
      const userMsg = JSON.stringify(req.messages);
      if (userMsg.includes('小众平台出行明细')) {
        return {
          content: {
            kind: 'ride_itinerary',
            applyDate: { value: '2026-08-12', quote: '2026-08-12' },
            segmentCount: { value: '1', quote: '共1笔' },
            itineraryTotal: { value: '42.50', quote: '车费 42.50' },
            segments: [
              {
                index: 1,
                date: { value: '2026-08-11', quote: '2026-08-11' },
                city: { value: '上海市', quote: '上海市' },
                origin: { value: '人民广场', quote: '人民广场' },
                destination: { value: '陆家嘴', quote: '陆家嘴' },
                amount: { value: '42.50', quote: '42.50' },
              },
            ],
          },
        };
      }
      // Forbidden unanchored vat_invoice must be refused by L3 so the file stays unrecognised.
      return { content: { kind: 'vat_invoice', totalAmount: { value: '100.00', quote: '100.00' } } };
    });

    const llm: LlmConfig = {
      baseUrl: fakeServer.baseUrl,
      apiKey: 'test-key',
      textModel: 'fake-text',
      visionModel: 'fake-vision',
      timeoutMs: 5_000,
      concurrency: 3,
    };
    const decodeTag = (bytes: Uint8Array) => docsByTag.get(new TextDecoder().decode(bytes))!;
    const readers: DocReaders = {
      pdf: async (bytes) => decodeTag(bytes),
      image: async (bytes) => decodeTag(bytes),
    };
    const parser: CorpusParser = (input) =>
      parseMaterial(input, readers, LAYOUTS, {
        llm,
        prepareVisionImages: async () => [{ mime: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }],
      });

    put('ride_itinerary/generic/standard.pdf', 'l1-itinerary');
    expectFields('ride_itinerary/generic/standard.pdf', {
      applyDate: '2026-08-11',
      segmentCount: '1',
      itineraryTotal: '38.40',
      'segments[0].date': '2026-08-10',
      'segments[0].city': '上海市',
      'segments[0].origin': '虹桥火车站',
      'segments[0].destination': '徐家汇',
      'segments[0].amount': '38.40',
    });
    put('ride_itinerary/generic/unusual.pdf', 'l2-itinerary');
    expectFields('ride_itinerary/generic/unusual.pdf', {
      applyDate: '2026-08-12',
      segmentCount: '1',
      itineraryTotal: '42.50',
      'segments[0].date': '2026-08-11',
      'segments[0].city': '上海市',
      'segments[0].origin': '人民广场',
      'segments[0].destination': '陆家嘴',
      'segments[0].amount': '42.50',
    });
    put('hotel_folio/labelled/clear.jpg', 'l1-folio-photo');
    expectFields('hotel_folio/labelled/clear.jpg', { checkIn: '2026-08-09', checkOut: '2026-08-12' });
    put('hotel_folio/labelled/low-ocr.jpg', 'l2-folio-low-ocr');
    expectFields('hotel_folio/labelled/low-ocr.jpg', { checkIn: '2026-08-15', checkOut: '2026-08-18' });
    put('unrecognised/misc.pdf', 'unrecognised-misc');

    const lines: string[] = [];
    const code = await runPrivateGate(root, { parse: parser, out: (line) => lines.push(line) });
    const report = lines.join('\n');

    expect(code).toBe(0);
    // Only the 2 L2 escalations + 1 unrecognised file called the server (standard.pdf & clear.jpg stayed L1-local).
    expect(fakeServer.requests).toHaveLength(3);
    expect(fakeServer.requests.map((r) => r.model).sort()).toEqual(['fake-text', 'fake-text', 'fake-vision']);

    // PDF itinerary group: 1 L1 + 1 L2 rescue (llm_fallback).
    expect(report).toMatch(/ride_itinerary\/generic\s+pdf\s+\(l1-hit-rate\)\s+1\/2\s+50\.0%\s+-\s+info/);
    expect(report).toMatch(/ride_itinerary\/generic\s+pdf\s+\(recognition\)\s+2\/2\s+100\.0%\s+>= 100\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    expect(report).toMatch(/ride_itinerary\/generic\s+pdf\s+itineraryTotal\s+2\/2\s+100\.0%\s+>= 100\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    // Image folio group: 1 L1 + 1 L2 low-OCR repair (delayMs=25 → avg latency >= 10ms).
    expect(report).toMatch(/hotel_folio\/labelled\s+image\s+\(l1-hit-rate\)\s+1\/2\s+50\.0%\s+-\s+info/);
    expect(report).toMatch(/hotel_folio\/labelled\s+image\s+\(recognition\)\s+2\/2\s+100\.0%\s+>= 98\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    expect(report).toMatch(/hotel_folio\/labelled\s+image\s+checkIn\s+2\/2\s+100\.0%\s+>= 98\.0%\s+ok\s+1\/2\s+50\.0%\s+1/);
    const imgLatency = /hotel_folio\/labelled\s+image\s+\(avg-latency-ms\)\s+-\s+(\d+\.\d)ms\s+-\s+info/.exec(report);
    expect(imgLatency).not.toBeNull();
    expect(Number(imgLatency![1])).toBeGreaterThanOrEqual(10);
    // Unrecognised group stayed unrecognised despite L2 attempting forbidden vat_invoice; L2 was invoked so L1 hit is 0/1.
    expect(report).toMatch(/unrecognised\s+pdf\s+\(l1-hit-rate\)\s+0\/1\s+0\.0%\s+-\s+info/);
    expect(report).toMatch(/unrecognised\s+pdf\s+\(recognition\)\s+1\/1\s+100\.0%\s+>= 100\.0%\s+ok\s+0\/1\s+0\.0%\s+0/);
    // Overall summary: 5 files (2 L1-local hits, 2 L2 rescues, 1 L2-invoked unrecognised; 20 field checks: 10 L1, 10 L2).
    expect(report).toMatch(/\(summary\)\s+all\s+\(l1-hit-rate\)\s+2\/5\s+40\.0%\s+-\s+info/);
    expect(report).toMatch(/\(summary\)\s+all\s+\(recognition\)\s+5\/5\s+100\.0%\s+-\s+info\s+2\/5\s+40\.0%\s+2/);
    expect(report).toMatch(/\(summary\)\s+all\s+\(fields\)\s+20\/20\s+100\.0%\s+-\s+info\s+10\/20\s+50\.0%\s+10/);
  });

  it('never leaks canary file names, paths, prompt text, model raw output, credentials, or field values on L2 runs (#485)', async () => {
    const CANARY_FILE = 'zz-canary-file-8812';
    const CANARY_PROMPT = 'CANARY_PROMPT_TEXT_7731';
    const CANARY_HOTEL = 'CanaryHotel-4419';
    const CANARY_QUOTE = 'CanaryQuote-9942';
    const CANARY_RAW_MODEL = 'RAW_MODEL_OUTPUT_CANARY_3318';
    const CANARY_RAW_ERROR = 'RAW_ERROR_BODY_CANARY_2209';
    const CANARY_API_KEY = 'sk-canary-key-9012';
    const CANARY_TEXT_MODEL = 'canary-text-model-001';
    const CANARY_WRONG_EXPECTED = 'CanaryExpected-5501';

    fakeServer = await startFakeOpenAiServer(async (req, index) => {
      if (index === 0) {
        return {
          content: {
            kind: 'hotel_folio',
            hotelName: { value: CANARY_HOTEL, quote: CANARY_QUOTE },
            checkIn: { value: '2026-08-15', quote: 'In 2026-08-15' },
            checkOut: { value: '2026-08-18', quote: 'Out 2026-08-18' },
            folioTotal: { value: '920.00', quote: 'Sum 920.00' },
            debugNote: CANARY_RAW_MODEL,
          },
        };
      }
      return { status: 500, text: `upstream failed: ${CANARY_RAW_ERROR} for ${req.model}` };
    });

    const pdf1 = await makeTextPdf([CANARY_PROMPT, CANARY_HOTEL, 'In 2026-08-15', 'Out 2026-08-18', 'Sum 920.00']);
    const pdf2 = await makeTextPdf([CANARY_PROMPT, 'Second broken folio without labels']);
    putBytes(`hotel_folio/labelled/${CANARY_FILE}-1.pdf`, pdf1);
    expectFields(`hotel_folio/labelled/${CANARY_FILE}-1.pdf`, {
      hotelName: CANARY_WRONG_EXPECTED,
      checkIn: '2026-08-15',
      checkOut: '2026-08-18',
    });
    putBytes(`hotel_folio/labelled/${CANARY_FILE}-2.pdf`, pdf2);
    expectFields(`hotel_folio/labelled/${CANARY_FILE}-2.pdf`, { checkIn: '2026-08-20', checkOut: '2026-08-22' });

    process.env['BAOX_LLM_BASE_URL'] = fakeServer.baseUrl;
    process.env['BAOX_LLM_API_KEY'] = CANARY_API_KEY;
    process.env['BAOX_LLM_TEXT_MODEL'] = CANARY_TEXT_MODEL;

    const lines: string[] = [];
    const code = await runPrivateGate(root, { out: (line) => lines.push(line) });
    const report = lines.join('\n');

    // Confirm L2 really ran and received the canary prompt text over loopback HTTP.
    expect(fakeServer.requests).toHaveLength(2);
    expect(JSON.stringify(fakeServer.requests[0]?.messages)).toContain(CANARY_PROMPT);
    expect(code).toBe(1);
    expect(report.length).toBeGreaterThan(0);

    for (const canary of [
      CANARY_FILE,
      root,
      tmpdir(),
      CANARY_PROMPT,
      CANARY_HOTEL,
      CANARY_QUOTE,
      CANARY_RAW_MODEL,
      CANARY_RAW_ERROR,
      CANARY_API_KEY,
      CANARY_TEXT_MODEL,
      CANARY_WRONG_EXPECTED,
      fakeServer.baseUrl,
      '严禁编造',
      '宁缺毋猜',
      '2026-08-15',
      '2026-08-18',
      '920.00',
    ]) {
      expect(report).not.toContain(canary);
    }
  });

  it('does not count low-OCR (< 0.90) photos when L2 is off/degraded or L2-invoked unrecognised samples as L1 hits', async () => {
    const obs = (id: string, x: number, y: number, raw: string, score?: number): TextObservation => ({
      id,
      page: 1,
      x,
      y,
      width: Math.max(12, raw.length * 7),
      height: 12,
      text: normalise(raw),
      raw,
      ...(score !== undefined ? { score } : {}),
    });

    const lowOcrFolio: ParseDoc = {
      mediaType: 'image',
      pageCount: 1,
      codes: [],
      observations: [
        obs('p1.1', 40, 780, '入住日期：2026-08-09', 0.72),
        obs('p1.2', 40, 740, '离店日期：2026-08-12', 0.99),
        obs('p1.3', 40, 700, '消费合计：880.00', 0.99),
      ],
    };
    const clearFolio: ParseDoc = {
      mediaType: 'image',
      pageCount: 1,
      codes: [],
      observations: [
        obs('p1.1', 40, 780, '入住日期：2026-08-09', 0.99),
        obs('p1.2', 40, 740, '离店日期：2026-08-12', 0.99),
        obs('p1.3', 40, 700, '消费合计：880.00', 0.99),
      ],
    };
    const miscDoc: ParseDoc = {
      mediaType: 'pdf',
      pageCount: 1,
      codes: [],
      observations: [obs('p1.1', 40, 760, '普通会议纪要')],
    };

    const docs = new Map<string, ParseDoc>([
      ['low-ocr', lowOcrFolio],
      ['clear', clearFolio],
      ['misc', miscDoc],
    ]);
    const readers: DocReaders = {
      pdf: async (bytes) => docs.get(new TextDecoder().decode(bytes))!,
      image: async (bytes) => docs.get(new TextDecoder().decode(bytes))!,
    };

    put('hotel_folio/labelled/low.jpg', 'low-ocr');
    expectFields('hotel_folio/labelled/low.jpg', { checkIn: '2026-08-09', checkOut: '2026-08-12' });
    put('hotel_folio/labelled/clear.jpg', 'clear');
    expectFields('hotel_folio/labelled/clear.jpg', { checkIn: '2026-08-09', checkOut: '2026-08-12' });
    put('unrecognised/misc.pdf', 'misc');

    // 1. L2 OFF: low-OCR photo (< 0.90) is NOT counted as an L1 hit (1/2 for folio), while unrecognised stayed L1-local (1/1).
    const offLines: string[] = [];
    const offCode = await runPrivateGate(root, {
      parse: (input) => parseMaterial(input, readers, LAYOUTS, { llm: null }),
      out: (line) => offLines.push(line),
    });
    const offReport = offLines.join('\n');
    expect(offCode).toBe(0);
    expect(offReport).toMatch(/hotel_folio\/labelled\s+image\s+\(l1-hit-rate\)\s+1\/2\s+50\.0%\s+-\s+info/);
    expect(offReport).toMatch(/hotel_folio\/labelled\s+image\s+\(recognition\)\s+2\/2\s+100\.0%\s+>= 98\.0%\s+ok\s+1\/2\s+50\.0%\s+0/);
    expect(offReport).toMatch(/unrecognised\s+pdf\s+\(l1-hit-rate\)\s+1\/1\s+100\.0%\s+-\s+info/);
    expect(offReport).toMatch(/\(summary\)\s+all\s+\(l1-hit-rate\)\s+2\/3\s+66\.7%\s+-\s+info/);

    // 2. L2 ON (vision fails HTTP 500 degrading to L1; text returns unknown for unrecognised):
    // neither the degraded low-OCR photo nor the L2-invoked unrecognised sample counts as an L1 hit!
    fakeServer = await startFakeOpenAiServer((req) => {
      if (req.model === 'fake-vision') return { status: 500, json: { error: { message: 'vision down' } } };
      return { content: { kind: 'unknown' } };
    });
    const llm: LlmConfig = {
      baseUrl: fakeServer.baseUrl,
      apiKey: 'test-key',
      textModel: 'fake-text',
      visionModel: 'fake-vision',
      timeoutMs: 5_000,
      concurrency: 2,
    };
    const onLines: string[] = [];
    const onCode = await runPrivateGate(root, {
      parse: (input) =>
        parseMaterial(input, readers, LAYOUTS, {
          llm,
          prepareVisionImages: async () => [{ mime: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }],
        }),
      out: (line) => onLines.push(line),
    });
    const onReport = onLines.join('\n');
    expect(onCode).toBe(0);
    expect(fakeServer.requests).toHaveLength(2);
    expect(onReport).toMatch(/hotel_folio\/labelled\s+image\s+\(l1-hit-rate\)\s+1\/2\s+50\.0%\s+-\s+info/);
    expect(onReport).toMatch(/unrecognised\s+pdf\s+\(l1-hit-rate\)\s+0\/1\s+0\.0%\s+-\s+info/);
    expect(onReport).toMatch(/unrecognised\s+pdf\s+\(recognition\)\s+1\/1\s+100\.0%\s+>= 100\.0%\s+ok\s+0\/1\s+0\.0%\s+0/);
    expect(onReport).toMatch(/\(summary\)\s+all\s+\(l1-hit-rate\)\s+1\/3\s+33\.3%\s+-\s+info/);
  });
});
