import { afterEach, describe, expect, it } from 'vitest';
import type { ParseOutcome } from './parse/dispatch';
import { parseMaterial } from './parse/material';
import { snapshotReaders } from './parse/snapshot';
import { caseDoc, huazhuStay } from './parse/testing/snapshot-cases';
import { byFileName, fieldValues, sample, type Upload } from './test/api';
import { loadParsePresets, presetParser, sha256 } from './test/parse-presets';
import { scenario, scenarioServer, type ScenarioServer } from './test/scenario';

let server: ScenarioServer;
afterEach(() => server.close());

describe('hotel pairing with duplicate amounts (#357)', () => {
  it.each([
    { invoices: 2, folios: 1 },
    { invoices: 1, folios: 2 },
    { invoices: 2, folios: 2 },
  ])('leaves $invoices invoices and $folios folios unpaired rather than guessing', async ({ invoices, folios }) => {
    const presets = loadParsePresets();
    const outcomes: Record<string, ParseOutcome> = {};
    const materials: Upload[] = [];
    const groups: [string, number][] = [['m01', invoices], ['m02', folios]];
    for (const [prefix, count] of groups) {
      const original = sample(prefix);
      const preset = Object.entries(presets).find(([name]) => name.startsWith(prefix))?.[1];
      if (!preset || preset.outcome.outcome !== 'recognised') throw new Error(`missing recognised preset for ${prefix}`);
      for (let index = 0; index < count; index++) {
        const bytes = Buffer.concat([original.bytes, Buffer.from(`\n% ${prefix}-${index}`)]);
        materials.push({ ...original, name: `${prefix}-${index}.pdf`, bytes });
        outcomes[sha256(bytes)] = {
          ...preset.outcome,
          candidates: preset.outcome.candidates.map((candidate) => candidate.key === 'invoiceNumber'
            ? { ...candidate, value: index === 0 ? '26312000000098127734' : '26312000000098127735' }
            : candidate),
        };
      }
    }
    server = await scenarioServer({ parser: presetParser(outcomes) });
    const { reached: snapshot } = await scenario(server).at('pending', { materials });
    const invoiceIds = snapshot.materials.filter((material) => material.kind === 'vat_invoice').map((material) => material.materialId);
    const folioIds = snapshot.materials.filter((material) => material.kind === 'hotel_folio').map((material) => material.materialId);

    expect(invoiceIds).toHaveLength(invoices);
    expect(folioIds).toHaveLength(folios);
    expect(snapshot.materials.every((material) => material.linkedMaterialIds.length === 0)).toBe(true);
    expect(snapshot.lines).toHaveLength(invoices);
    for (const line of snapshot.lines) expect(line).toMatchObject({ date: '2026-08-22', referenceMaterialIds: [], grossAmount: '3640.00' });
    expect(snapshot.pendingItems.filter((item) => item.status === 'open').map((item) => item.itemId).sort()).toEqual([
      ...invoiceIds.flatMap((id) => [`stay_folio_missing.${id}`]),
      ...folioIds.map((id) => `stay_invoice_missing.${id}`),
    ].sort());
  });
});

describe('结账单 date order in the inventory (#448)', () => {
  // The real 华住 结账单 capture with its stay dates reprinted (`huazhuStay`), parsed by the real 版式 from its snapshot
  // document, and uploaded under bytes of its own.
  async function folio(name: string, checkIn: string, checkOut: string): Promise<[Upload, ParseOutcome]> {
    const bytes = Buffer.from(`%PDF-1.4\n% ${name}\n`);
    const outcome = await parseMaterial({ materialId: name, fileName: name, mime: 'application/pdf', bytes }, snapshotReaders(huazhuStay(checkIn, checkOut)));
    return [{ name, bytes, type: 'application/pdf' }, outcome];
  }

  it('blocks a 离店 earlier than 入住 with a 待确认项; a same-day stay only gets a note', async () => {
    const [reversed, reversedOutcome] = await folio('结账单-颠倒.pdf', '2026-08-13', '2026-08-11');
    const [sameDay, sameDayOutcome] = await folio('结账单-同日.pdf', '2026-07-03', '2026-07-03');
    server = await scenarioServer({ parser: presetParser({ [sha256(reversed.bytes)]: reversedOutcome, [sha256(sameDay.bytes)]: sameDayOutcome }) });
    const { reached: snapshot } = await scenario(server).at('pending', { materials: [reversed, sameDay], stayTrio: 'answered' });

    const blocked = byFileName(snapshot, reversed.name);
    const noted = byFileName(snapshot, sameDay.name);
    expect(snapshot.pendingItems.filter((item) => item.status === 'open')).toEqual([
      expect.objectContaining({
        itemId: `validation_failure.${blocked.materialId}.dates_reversed`,
        materialId: blocked.materialId,
        title: `「${reversed.name}」入住和离店日期颠倒`,
        why: expect.stringContaining('离店日期 2026-08-11 早于入住日期 2026-08-13'),
      }),
    ]);
    expect(noted.checkText).toContain('入住与离店同日（2026-07-03），可能为凌晨入住，请核对原件。');
    expect(fieldValues(noted, 'rule:hotel_folio/labelled')).toMatchObject({ checkIn: '2026-07-03', checkOut: '2026-07-03' });
  });
});

describe('cross-brand 结账单 with timestamps and single-field date range (#480)', () => {
  async function hotelInvoice(tag: string, amounts: { netAmount: string; taxAmount: string; totalAmount: string }): Promise<[Upload, ParseOutcome]> {
    const base = sample('m01');
    const bytes = Buffer.concat([base.bytes, Buffer.from(`\n% ${tag}`)]);
    const m01 = Object.entries(loadParsePresets()).find(([name]) => name.startsWith('m01'))?.[1].outcome;
    if (m01?.outcome !== 'recognised') throw new Error('missing recognised preset for m01');
    const set: Readonly<Record<string, string>> = amounts;
    const outcome: ParseOutcome = {
      ...m01,
      candidates: m01.candidates.map((c) => (set[c.key] ? { ...c, value: set[c.key] ?? c.value } : c)),
    };
    return [{ ...base, name: `${tag}-发票.pdf`, bytes }, outcome];
  }

  it('pairs a photographed cross-brand timestamped folio with its hotel invoice into one stay line', async () => {
    const [invoice, invoiceOutcome] = await hotelInvoice('yaduo-780', { netAmount: '735.85', taxAmount: '44.15', totalAmount: '780.00' });
    const folioBytes = Buffer.concat([sample('r210').bytes, Buffer.from('\n% yaduo-folio')]);
    const folioUpload: Upload = { name: '亚朵酒店_结账单.jpg', bytes: folioBytes, type: 'image/jpeg' };
    const folioOutcome = await parseMaterial(
      { materialId: 'yaduo', fileName: folioUpload.name, mime: 'image/jpeg', bytes: new Uint8Array() },
      snapshotReaders(caseDoc('hotel-folio-cross-brand-timestamps')),
    );
    server = await scenarioServer({
      parser: presetParser({ [sha256(invoice.bytes)]: invoiceOutcome, [sha256(folioUpload.bytes)]: folioOutcome }),
    });

    const { reached: snapshot } = await scenario(server).at('project', { materials: [invoice, folioUpload] });
    const voucher = byFileName(snapshot, invoice.name);
    const folio = byFileName(snapshot, folioUpload.name);
    expect(folio).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', role: 'reference', status: 'ok', linkedMaterialIds: [voucher.materialId] });
    expect(snapshot.lines).toEqual([
      expect.objectContaining({
        voucherMaterialId: voucher.materialId,
        referenceMaterialIds: [folio.materialId],
        date: '2026-09-10',
        endDate: '2026-09-12',
        grossAmount: '780.00',
        category: { code: 'accommodation', label: '住宿' },
      }),
    ]);
  });

  it('pairs a single-field stay-range folio with its hotel invoice into one stay line', async () => {
    const [invoice, invoiceOutcome] = await hotelInvoice('vienna-1560', { netAmount: '1471.70', taxAmount: '88.30', totalAmount: '1560.00' });
    const folioBytes = Buffer.concat([sample('m02').bytes, Buffer.from('\n% vienna-folio')]);
    const folioUpload: Upload = { name: '维也纳酒店_结账单.pdf', bytes: folioBytes, type: 'application/pdf' };
    const folioOutcome = await parseMaterial(
      { materialId: 'vienna', fileName: folioUpload.name, mime: 'application/pdf', bytes: new Uint8Array() },
      snapshotReaders(caseDoc('hotel-folio-single-range-and-english')),
    );
    server = await scenarioServer({
      parser: presetParser({ [sha256(invoice.bytes)]: invoiceOutcome, [sha256(folioUpload.bytes)]: folioOutcome }),
    });

    const { reached: snapshot } = await scenario(server).at('project', { materials: [invoice, folioUpload] });
    const voucher = byFileName(snapshot, invoice.name);
    const folio = byFileName(snapshot, folioUpload.name);
    expect(folio).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', role: 'reference', status: 'ok', linkedMaterialIds: [voucher.materialId] });
    expect(snapshot.lines).toEqual([
      expect.objectContaining({
        voucherMaterialId: voucher.materialId,
        referenceMaterialIds: [folio.materialId],
        date: '2026-10-01',
        endDate: '2026-10-04',
        grossAmount: '1560.00',
        category: { code: 'accommodation', label: '住宿' },
      }),
    ]);
  });
});
