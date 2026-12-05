import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PDFDocument } from '@cantoo/pdf-lib';
import { GENERATED_DIR } from '@baox/fixtures';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareZXingModule, writeBarcode } from 'zxing-wasm/writer';
import { canvasWithCjk } from '../print/fonts';
import { byFileName, sample, type Upload } from '../test/api';
import { scenario, scenarioServer, type ScenarioServer } from '../test/scenario';
import { inlineExecutor } from './executor';
import { factsOf } from './facts';
import { parseMaterial } from './material';
import { ocrLoaded } from './ocr';
import { prepareImageForVision } from './preprocess';
import { productionReaders } from './readers-production';

const require = createRequire(import.meta.url);
const CJK_FONT = '"Hiragino Sans GB", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif';

let qrWriterPrepared: Promise<unknown> | null = null;
async function qrPng(payload: string, size = 180): Promise<Uint8Array> {
  if (!qrWriterPrepared) {
    const binary = readFileSync(require.resolve('zxing-wasm/writer/zxing_writer.wasm'));
    const wasmBinary = binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength) as ArrayBuffer;
    qrWriterPrepared = Promise.resolve(prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true }));
  }
  await qrWriterPrepared;
  const { image, error } = await writeBarcode(payload, { format: 'QRCode', sizeHint: size, withQuietZones: true });
  if (!image) throw new Error(`QR encoding failed: ${error}`);
  return new Uint8Array(await image.arrayBuffer());
}

type FolioRenderOptions = {
  width?: number;
  height?: number;
  qrPayload?: string;
  checkIn?: string;
  checkOut?: string;
  folioTotal?: string;
  inkColor?: string;
  paperColor?: string;
  shadow?: 'right' | 'diagonal';
};

// Synthesizes a clean two-column hotel 结账单 raster image (labels on the left, values on the right), with optional
// faint thermal ink and uneven shadow gradient.
async function renderFolioPng(options: FolioRenderOptions = {}): Promise<Uint8Array> {
  const width = options.width ?? 1000;
  const height = options.height ?? 1200;
  const checkIn = options.checkIn ?? '2026-08-09';
  const checkOut = options.checkOut ?? '2026-08-22';
  const folioTotal = options.folioTotal ?? '3640.00';

  const { createCanvas, loadImage } = await canvasWithCjk();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = options.paperColor ?? '#ffffff';
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = options.inkColor ?? '#111111';
  ctx.font = `bold 44px ${CJK_FONT}`;
  ctx.fillText('某某大酒店（上海店）', 100, 140);
  ctx.font = `36px ${CJK_FONT}`;
  ctx.fillText('宾客结账单', 100, 210);

  if (options.qrPayload) {
    const qr = await loadImage(Buffer.from(await qrPng(options.qrPayload, 160)));
    ctx.drawImage(qr, width - 240, 80, 160, 160);
  }

  const rows: [string, string][] = [
    ['入住人', '林颂宜'],
    ['房号', '1208'],
    ['入住日期', checkIn],
    ['离店日期', checkOut],
    ['天数', '13'],
    ['房价', '280.00'],
    ['消费合计', folioTotal],
  ];
  let y = 340;
  for (const [label, value] of rows) {
    ctx.fillText(label, 100, y);
    ctx.fillText(value, 560, y);
    y += 90;
  }

  if (options.shadow) {
    const image = ctx.getImageData(0, 0, width, height);
    const { data } = image;
    for (let py = 0; py < height; py += 1) {
      for (let px = 0; px < width; px += 1) {
        const t = options.shadow === 'diagonal' ? (px / width) * 0.65 + (py / height) * 0.35 : px / width;
        // Heavy cast shadow: bright upper-left (1.0), deep shadow on right/bottom (down to 0.22).
        const factor = 1 - 0.78 * Math.min(1, Math.max(0, t));
        const idx = (py * width + px) * 4;
        data[idx] = Math.round((data[idx] ?? 255) * factor);
        data[idx + 1] = Math.round((data[idx + 1] ?? 255) * factor);
        data[idx + 2] = Math.round((data[idx + 2] ?? 255) * factor);
      }
    }
    ctx.putImageData(image, 0, 0);
  }

  return new Uint8Array(await canvas.encode('png'));
}

// Synthesizes a severely faded thermal/dot-matrix dining receipt (~12 gray levels ink contrast + cast shadow).
async function renderFaintThermalDiningPng(): Promise<Uint8Array> {
  const width = 900;
  const height = 1000;
  const { createCanvas } = await canvasWithCjk();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ecebe6';
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = '#e3e2dd';
  ctx.font = `36px ${CJK_FONT}`;
  const lines = [
    ['结账单', 340, 120],
    ['商户：小河餐厅', 90, 240],
    ['日期：2026-08-18', 90, 340],
    ['家常菜', 90, 460],
    ['300.00', 620, 460],
    ['优惠：60.00', 90, 580],
    ['实付：240.00', 90, 700],
  ] as const;
  for (const [text, x, y] of lines) ctx.fillText(text, x, y);

  // Heavy uneven shadow across the bottom half.
  const image = ctx.getImageData(0, 0, width, height);
  const { data } = image;
  for (let py = 0; py < height; py += 1) {
    const factor = 1 - 0.7 * (py / height);
    for (let px = 0; px < width; px += 1) {
      const idx = (py * width + px) * 4;
      data[idx] = Math.round((data[idx] ?? 255) * factor);
      data[idx + 1] = Math.round((data[idx + 1] ?? 255) * factor);
      data[idx + 2] = Math.round((data[idx + 2] ?? 255) * factor);
    }
  }
  ctx.putImageData(image, 0, 0);
  return new Uint8Array(await canvas.encode('png'));
}

async function imageOnlyPdf(pages: readonly Uint8Array[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const pngBytes of pages) {
    const image = await doc.embedPng(pngBytes);
    const page = doc.addPage([595, 842]);
    const scale = Math.min((595 - 40) / image.width, (842 - 40) / image.height);
    const drawW = image.width * scale;
    const drawH = image.height * scale;
    page.drawImage(image, { x: (595 - drawW) / 2, y: (842 - drawH) / 2, width: drawW, height: drawH });
  }
  return doc.save();
}

describe('image-only scanned PDF rasterization', () => {
  it('leaves clean text-layer PDFs untouched with zero OCR loading', async () => {
    const bytes = new Uint8Array(readFileSync(join(GENERATED_DIR, 'm01-hotel-invoice.pdf')));
    const loadedBefore = ocrLoaded();
    const doc = await productionReaders.pdf(bytes);
    expect(doc.mediaType).toBe('pdf');
    expect(doc.scanned).toBeUndefined();
    expect(doc.observations.length).toBeGreaterThan(0);
    // If OCR was not already loaded in this singleFork runner, reading a text-layer PDF must not load it.
    expect(ocrLoaded()).toBe(loadedBefore);
  });

  it('rasterises an image-only scanned PDF into OCR text observations and QR payloads', async () => {
    const qrPayload = 'https://example.invalid/folio/20260809';
    const pdfBytes = await imageOnlyPdf([await renderFolioPng({ qrPayload })]);
    const doc = await productionReaders.pdf(pdfBytes);

    expect(doc).toMatchObject({ mediaType: 'image', scanned: true, pageCount: 1 });
    expect(doc.observations.length).toBeGreaterThan(0);
    expect(doc.codes).toEqual([qrPayload]);

    const outcome = await parseMaterial({ materialId: 'scan-1', fileName: 'scanned-folio.pdf', mime: 'application/pdf', bytes: pdfBytes }, productionReaders);
    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled', missing: [], ocrBacked: true });
    if (outcome.outcome !== 'recognised') throw new Error('scanned PDF was not recognised');
    expect(factsOf(outcome).values).toMatchObject({
      checkIn: '2026-08-09',
      checkOut: '2026-08-22',
      folioTotal: '3640.00',
    });
  }, 120_000);

  it('rasterises every page of a multi-page image-only scanned PDF with 1-based page numbers and unique observation ids', async () => {
    const { createCanvas } = await canvasWithCjk();
    const page2 = createCanvas(900, 600);
    const ctx = page2.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 900, 600);
    ctx.fillStyle = '#111111';
    ctx.font = `40px ${CJK_FONT}`;
    ctx.fillText('第二页明细附注', 100, 200);
    const page2Png = new Uint8Array(await page2.encode('png'));

    const pdfBytes = await imageOnlyPdf([await renderFolioPng(), page2Png]);
    const doc = await productionReaders.pdf(pdfBytes);

    expect(doc).toMatchObject({ mediaType: 'image', scanned: true, pageCount: 2 });
    const page1Obs = doc.observations.filter((o) => o.page === 1);
    const page2Obs = doc.observations.filter((o) => o.page === 2);
    expect(page1Obs.length).toBeGreaterThan(0);
    expect(page2Obs.length).toBeGreaterThan(0);
    expect(page1Obs.every((o) => o.id.startsWith('p1.'))).toBe(true);
    expect(page2Obs.every((o) => o.id.startsWith('p2.'))).toBe(true);
    expect(page2Obs.some((o) => o.text.includes('第二页'))).toBe(true);
  }, 120_000);
});

describe('local photo preprocessing before OCR', () => {
  it.each([7, -7])('deskews a %s-degree tilted paper folio photo so coordinate-based label parsing binds every field', async (angle) => {
    const clean = await renderFolioPng();
    const tilted = new Uint8Array(await sharp(clean).rotate(angle, { background: '#f8f8f6' }).png().toBuffer());
    const outcome = await parseMaterial({ materialId: `tilt-${angle}`, fileName: `tilted-${angle}.png`, mime: 'image/png', bytes: tilted }, productionReaders);

    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled', missing: [], ocrBacked: true });
    if (outcome.outcome !== 'recognised') throw new Error(`tilted ${angle}° photo was not recognised`);
    expect(factsOf(outcome).values).toMatchObject({
      checkIn: '2026-08-09',
      checkOut: '2026-08-22',
      folioTotal: '3640.00',
    });
  }, 120_000);

  it.each([180, 186])('detects %s-degree upside-down orientation and reads every folio field cleanly', async (angle) => {
    const clean = await renderFolioPng();
    const inverted = new Uint8Array(await sharp(clean).rotate(angle, { background: '#f8f8f6' }).png().toBuffer());
    const outcome = await parseMaterial({ materialId: `inv-${angle}`, fileName: `inverted-${angle}.png`, mime: 'image/png', bytes: inverted }, productionReaders);

    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled', missing: [], ocrBacked: true });
    if (outcome.outcome !== 'recognised') throw new Error(`inverted ${angle}° photo was not recognised`);
    expect(factsOf(outcome).values).toMatchObject({
      checkIn: '2026-08-09',
      checkOut: '2026-08-22',
      folioTotal: '3640.00',
    });
  }, 120_000);

  it('normalises uneven shadow lighting and enhances faint thermal ink on a paper folio photo', async () => {
    const shadowedThermal = new Uint8Array(
      await sharp(
        await renderFolioPng({
          paperColor: '#eceae4',
          inkColor: '#e2e0da',
          shadow: 'diagonal',
        }),
      )
        .jpeg({ quality: 75 })
        .toBuffer(),
    );
    const outcome = await parseMaterial({ materialId: 'shadow-folio', fileName: 'shadow-folio.jpg', mime: 'image/jpeg', bytes: shadowedThermal }, productionReaders);

    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled', missing: [], ocrBacked: true });
    if (outcome.outcome !== 'recognised') throw new Error('shadowed thermal folio photo was not recognised');
    expect(factsOf(outcome).values).toMatchObject({
      checkIn: '2026-08-09',
      checkOut: '2026-08-22',
      folioTotal: '3640.00',
    });
  }, 120_000);

  it('enhances a faint low-contrast thermal dining receipt without losing paidAmount', async () => {
    const faint = new Uint8Array(await sharp(await renderFaintThermalDiningPng()).jpeg({ quality: 75 }).toBuffer());
    const outcome = await parseMaterial({ materialId: 'faint-dining', fileName: 'faint-dining.jpg', mime: 'image/jpeg', bytes: faint }, productionReaders);

    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'dining_receipt', layout: 'labelled', missing: [], ocrBacked: true });
    if (outcome.outcome !== 'recognised') throw new Error('faint thermal dining receipt was not recognised');
    expect(factsOf(outcome).values).toMatchObject({
      paidAmount: '240.00',
    });
  }, 120_000);

  it('keeps clean high-contrast screenshots crisp without degrading OCR confidence', async () => {
    const clean = await renderFolioPng();
    const doc = await productionReaders.image(clean);
    const outcome = await parseMaterial({ materialId: 'clean-folio', fileName: 'clean-folio.png', mime: 'image/png', bytes: clean }, productionReaders);

    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled', missing: [], ocrBacked: true });
    if (outcome.outcome !== 'recognised') throw new Error('clean folio was not recognised');
    expect(factsOf(outcome).values).toMatchObject({
      checkIn: '2026-08-09',
      checkOut: '2026-08-22',
      folioTotal: '3640.00',
    });
    const scores = doc.observations.map((o) => o.score ?? 0);
    const meanScore = scores.reduce((a, b) => a + b, 0) / scores.length;
    expect(meanScore).toBeGreaterThanOrEqual(0.92);
  }, 120_000);

  it('does not wash out dark-mode mobile payment screenshots', async () => {
    const { createCanvas } = await canvasWithCjk();
    const canvas = createCanvas(800, 1100);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#181818';
    ctx.fillRect(0, 0, 800, 1100);
    ctx.fillStyle = '#f5f5f5';
    ctx.font = `36px ${CJK_FONT}`;
    ctx.fillText('支付成功', 310, 180);
    ctx.font = `bold 52px ${CJK_FONT}`;
    ctx.fillText('-364.00', 280, 290);
    ctx.font = `32px ${CJK_FONT}`;
    ctx.fillText('支付时间', 90, 460);
    ctx.fillText('2026-08-09 14:20:00', 360, 460);
    ctx.fillText('收款方', 90, 560);
    ctx.fillText('全季酒店', 360, 560);
    const darkPng = new Uint8Array(await canvas.encode('png'));

    const outcome = await parseMaterial({ materialId: 'dark-pay', fileName: 'dark-pay.png', mime: 'image/png', bytes: darkPng }, productionReaders);
    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'payment_screenshot', missing: [], ocrBacked: true });
    if (outcome.outcome !== 'recognised') throw new Error('dark-mode payment screenshot was not recognised');
    expect(factsOf(outcome).values).toMatchObject({ amount: '364.00', payDate: '2026-08-09' });
  }, 120_000);
});

describe('prepareImageForVision', () => {
  it('crops paper-on-desk photos to a clean JPEG, preserves shadowed full-frame receipts, and caps oversized images', async () => {
    const deskPhoto = new Uint8Array(readFileSync(join(GENERATED_DIR, 'r210-hotel-folio-photo.jpg')));
    const cropped = await prepareImageForVision(deskPhoto);
    expect(cropped.subarray(0, 3)).toEqual(new Uint8Array([0xff, 0xd8, 0xff]));
    const croppedMeta = await sharp(cropped).metadata();
    expect(croppedMeta.format).toBe('jpeg');
    expect(croppedMeta.width).toBeLessThan(850);
    expect(croppedMeta.height).toBeLessThan(1100);
    expect(croppedMeta.width).toBeGreaterThan(500);
    expect(croppedMeta.height).toBeGreaterThan(700);

    const shadowed = await renderFolioPng({ paperColor: '#eceae4', inkColor: '#444444', shadow: 'diagonal' });
    const preserved = await prepareImageForVision(shadowed);
    const preservedMeta = await sharp(preserved).metadata();
    expect(preservedMeta).toMatchObject({ format: 'jpeg', width: 1000, height: 1200 });

    const huge = new Uint8Array(await sharp(await renderFolioPng()).resize(2600, 3120).png().toBuffer());
    const capped = await prepareImageForVision(huge);
    const cappedMeta = await sharp(capped).metadata();
    expect(cappedMeta.format).toBe('jpeg');
    expect(Math.max(cappedMeta.width ?? 0, cappedMeta.height ?? 0)).toBeLessThanOrEqual(2048);
  }, 120_000);
});

describe('end-to-end HTTP task scenarios with scanned PDFs and preprocessed photos', () => {
  let server: ScenarioServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  it('flows an image-only scanned PDF folio through 材料盘点, fact_correctable edit, 费用事件, 整单明细确认, and 打印稿', async () => {
    server = await scenarioServer({ parser: inlineExecutor() });
    const alice = await server.signIn('alice');
    const scannedFolio: Upload = {
      name: '扫描结账单.pdf',
      type: 'application/pdf',
      bytes: Buffer.from(await imageOnlyPdf([await renderFolioPng()])),
    };

    const scene = await scenario(server, alice).at('actions', { materials: ['m01', scannedFolio] });
    const confirmed = scene.reached;
    const invoice = byFileName(confirmed, sample('m01').name);
    const folio = byFileName(confirmed, scannedFolio.name);

    expect(folio).toMatchObject({
      mediaType: 'pdf',
      kind: 'hotel_folio',
      layout: 'labelled',
      role: 'reference',
      status: 'ok',
      linkedMaterialIds: [invoice.materialId],
    });
    // Clean text-layer invoice stays fact_locked; scanned-PDF folio stays fact_correctable.
    expect(invoice.fields.find((f) => f.key === 'totalAmount')?.editClass).toBe('fact_locked');
    expect(folio.fields.find((f) => f.key === 'checkIn')?.editClass).toBe('fact_correctable');
    expect(folio.fields.find((f) => f.key === 'checkOut')?.editClass).toBe('fact_correctable');
    expect(folio.fields.find((f) => f.key === 'folioTotal')?.editClass).toBe('fact_correctable');

    expect(confirmed.events).toEqual([
      expect.objectContaining({
        voucherMaterialId: invoice.materialId,
        referenceMaterialIds: [folio.materialId],
        date: '2026-08-09',
        endDate: '2026-08-22',
        grossAmount: '3640.00',
      }),
    ]);
    expect(confirmed.lines).toEqual([
      expect.objectContaining({
        voucherMaterialId: invoice.materialId,
        referenceMaterialIds: [folio.materialId],
        date: '2026-08-09',
        endDate: '2026-08-22',
        grossAmount: '3640.00',
      }),
    ]);

    // Generate 打印稿 (print sheet) and download the composed A4 PDF.
    const printRes = await alice.post(`/api/tasks/${confirmed.task.taskId}/actions/generate-print-sheet`, {});
    expect(printRes.status).toBe(200);
    const printed = (await printRes.json()) as typeof confirmed;
    expect(printed.printSheet.status).toBe('generated');
    expect(printed.printSheet.pages).toEqual([
      expect.objectContaining({
        top: expect.objectContaining({ fileName: sample('m01').name }),
        bottom: expect.objectContaining({ fileName: scannedFolio.name }),
      }),
    ]);
    const pdfRes = await alice.request(printed.printSheet.url ?? '');
    expect(pdfRes.status).toBe(200);
    const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
    expect(Buffer.from(pdfBytes.subarray(0, 5)).toString('latin1')).toBe('%PDF-');
    expect((await PDFDocument.load(pdfBytes)).getPageCount()).toBe(1);

    // Editing a fact_correctable scanned-PDF date is admitted, invalidates the standing confirmation and print sheet,
    // and dynamically flags nights_mismatch against parsed 天数=13 until nights is updated to 12.
    const edited = await scene.accept('answer-pending', { itemId: `edit.${folio.materialId}.checkIn`, answer: { value: '2026-08-10' } });
    expect(edited.confirmation.status).toBe('invalidated');
    expect(edited.printSheet.status).toBe('stale');
    expect(edited.pendingItems).toContainEqual(
      expect.objectContaining({ itemId: `validation_failure.${folio.materialId}.nights_mismatch`, status: 'open' }),
    );
    const aligned = await scene.accept('answer-pending', { itemId: `edit.${folio.materialId}.nights`, answer: { value: '12' } });
    expect(aligned.lines[0]?.date).toBe('2026-08-10');
    expect(aligned.confirmation.status).toBe('invalidated');
    expect(aligned.printSheet.status).toBe('stale');
  }, 180_000);

  it('flows a tilted, upside-down, shadowed faint-thermal folio photo through 材料盘点, 整单明细确认, and 打印稿', async () => {
    server = await scenarioServer({ parser: inlineExecutor() });
    const alice = await server.signIn('alice');
    const rawPhoto = await renderFolioPng({ paperColor: '#eceae4', inkColor: '#e0ded8', shadow: 'diagonal' });
    const toughPhotoBytes = Buffer.from(await sharp(rawPhoto).rotate(187, { background: '#dad8d2' }).jpeg({ quality: 78 }).toBuffer());
    const toughPhoto: Upload = {
      name: '纸质结账单照片.jpg',
      type: 'image/jpeg',
      bytes: toughPhotoBytes,
    };

    const scene = await scenario(server, alice).at('actions', { materials: ['m01', toughPhoto] });
    const confirmed = scene.reached;
    const invoice = byFileName(confirmed, sample('m01').name);
    const folio = byFileName(confirmed, toughPhoto.name);

    expect(folio).toMatchObject({
      mediaType: 'image',
      kind: 'hotel_folio',
      layout: 'labelled',
      role: 'reference',
      status: 'ok',
      linkedMaterialIds: [invoice.materialId],
    });
    expect(confirmed.lines).toEqual([
      expect.objectContaining({
        voucherMaterialId: invoice.materialId,
        referenceMaterialIds: [folio.materialId],
        date: '2026-08-09',
        endDate: '2026-08-22',
        grossAmount: '3640.00',
      }),
    ]);

    const printRes = await alice.post(`/api/tasks/${confirmed.task.taskId}/actions/generate-print-sheet`, {});
    expect(printRes.status).toBe(200);
    const printed = (await printRes.json()) as typeof confirmed;
    expect(printed.printSheet.status).toBe('generated');
    const pdfRes = await alice.request(printed.printSheet.url ?? '');
    expect(pdfRes.status).toBe(200);
    expect((await PDFDocument.load(new Uint8Array(await pdfRes.arrayBuffer()))).getPageCount()).toBe(1);
  }, 180_000);
});
