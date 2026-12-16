import { describe, expect, it, vi } from 'vitest';
import { KINDS } from '../../kind-policy';
import { compact, joinedRows, matchSpan, type ParseDoc, type TextObservation } from '../doc';
import { dispatch } from '../dispatch';
import { factsOf } from '../facts';
import { caseDoc } from '../testing/snapshot-cases';
import { einvoice, QR_SOURCE, readQr } from './einvoice';
import { LAYOUTS } from '.';

// Unit tests of the `vat_invoice/einvoice` layout on the text layer of @baox/fixtures as captured in the snapshot
// cases (`../snapshots/fixture-*`), with QR payloads injected into the document model. What each fixture reads as is
// scored by those cases (`snapshots.test.ts`); these tests edit the documents and check the shapes behind them.

vi.mock('unpdf', () => {
  throw new Error('a layout test loaded pdfjs: read the document from a snapshot case');
});

const AMAP_QR = '01,32,,26312000000101557402,69.19,20260813,,A1B2C3D4';

describe('vat_invoice/einvoice', () => {
  it('recognises m01 as a 专票 of this layout version', () => {
    expect(dispatch(caseDoc('fixture-m01-hotel-invoice'), LAYOUTS)).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', layout: 'einvoice', parserVersion: einvoice.version, kindLabel: '全电发票（专票）' });
  });

  it('keeps evidence refs to the text observations a value came from', () => {
    const outcome = dispatch(caseDoc('fixture-m03-amap-invoice'), LAYOUTS);
    if (outcome.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(outcome)}`);
    const number = outcome.candidates.find((c) => c.key === 'invoiceNumber');
    expect(number?.refs).toEqual([{ page: 1, observationIds: [expect.stringMatching(/^p1\.\d+$/)], text: '发票号码：26312000000101557402' }]);
  });

  // #200: anchors match joined rows, so a face split into several text runs reads like any other.
  it('recognises r01, whose 发票号码 label and digits are separate text runs', () => {
    const doc = caseDoc('fixture-r01-einvoice-split-number');
    // The fixture really splits them: no single observation carries label and digits together.
    expect(doc.observations.some((o) => /^发票号码:\d{20}$/.test(compact(o.text)))).toBe(false);

    const outcome = dispatch(doc, LAYOUTS);
    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', layout: 'einvoice', kindLabel: '全电发票（专票）', missing: [] });
    if (outcome.outcome !== 'recognised') throw new Error('expected recognised');
    const number = outcome.candidates.find((c) => c.key === 'invoiceNumber');
    expect(number?.value).toBe('26312000000098127801');
    // Evidence names every observation the row was joined from, and only real ones.
    const ids = new Set(doc.observations.map((o) => o.id));
    expect(number?.refs[0]?.observationIds.length).toBeGreaterThan(1);
    for (const id of number?.refs[0]?.observationIds ?? []) expect(ids.has(id)).toBe(true);
  });

  it('recognises r02, whose title is letter-spaced across runs', () => {
    const doc = caseDoc('fixture-r02-einvoice-spaced-title');
    expect(doc.observations.some((o) => /^电子发票\(.+\)$/.test(compact(o.text)))).toBe(false);

    const outcome = dispatch(doc, LAYOUTS);
    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', layout: 'einvoice', kindLabel: '全电发票（普票）', missing: [] });
  });

  // Its values are scored by the snapshot case (47.38 + 1.60 is the 合计 row over both item rows; the leading 运输服务
  // row alone is 41.55 + 1.25). Here: how the bundled row is told, and what is left without the v1 row.
  it('recognises an invoice that bundles an unrelated fee row beside a v1 service row, and takes its totals from the 合计 row', () => {
    const doc = caseDoc('fixture-r201-bundled-fee-invoice');
    const outcome = dispatch(doc, LAYOUTS);
    if (outcome.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(outcome)}`);
    expect(outcome.findings.filter((f) => f.kind === 'validation')).toEqual([]);
    // The bundled row is inside that total, so it is said out loud rather than passed over in silence.
    expect(outcome.findings).toContainEqual({ kind: 'advisory', code: 'bundled_items', message: '这张发票还开了：*经纪代理服务*平台服务费，价税合计把它们一起算了。' });

    // Even when every row is outside explicit accommodation/transport/dining, ADR-0045 still recognises the 全电发票
    // and defaults it to 招待费 (hospitality) while reporting distinct extra positive items as bundled_items.
    const noExplicit = { ...doc, observations: doc.observations.map((o) => (o.text.includes('运输服务') ? { ...o, text: o.text.replace('运输服务', '办公用品'), raw: o.raw.replace('运输服务', '办公用品') } : o)) };
    const defaultOut = dispatch(noExplicit, LAYOUTS);
    if (defaultOut.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(defaultOut)}`);
    expect(defaultOut).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice', missing: [] });
    const defaultVals = Object.fromEntries(defaultOut.candidates.map((c) => [c.key, c.value]));
    expect(KINDS.vat_invoice.categoryLabel(defaultVals)).toBe('招待费');
    expect(defaultOut.findings).toContainEqual({ kind: 'advisory', code: 'bundled_items', message: '这张发票还开了：*经纪代理服务*平台服务费，价税合计把它们一起算了。' });
  });

  // #206: the shapes the real corpus showed — a 交通运输服务 item row, and anchors that share a baseline with the field
  // printed beside them, so a whole joined row matches nothing.
  it('recognises r206, a 交通运输服务 invoice whose 发票号码 and 开票日期 share one baseline', () => {
    const doc = caseDoc('fixture-r206-transport-invoice');
    // The fixture really shares baselines: the row carrying 发票号码 carries 开票日期 too, and the title row carries the
    // 联次 beside it, so neither row reads as one anchor.
    const lines = joinedRows(doc);
    for (const pattern of [/^电子发票\((增值税专用发票|普通发票)\)$/, /^发票号码:(\d{20})$/, /^开票日期:(\d{4})年(\d{2})月(\d{2})日$/]) {
      expect(lines.some((row) => pattern.test(row.text))).toBe(false);
      expect(matchSpan(lines, pattern)).not.toBeNull();
    }

    const outcome = dispatch(doc, LAYOUTS);
    if (outcome.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(outcome)}`);
    expect(outcome).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice', kindLabel: '全电发票（普票）', missing: [] });
    // 交通运输服务 lands in the same 市内交通 category 运输服务 does: no new category, no new kind.
    const values = Object.fromEntries(outcome.candidates.filter((c) => c.source === `rule:${outcome.kind}/${outcome.layout}`).map((c) => [c.key, c.value]));
    expect(KINDS.vat_invoice.categoryLabel(values)).toBe('市内交通');
  });

  // #199: the goods table of a real face is not laid out the way a hand-written HTML table is. The column header is
  // centred over a column far wider than the label, while the cell under it is left-aligned at the column's border —
  // so the 项目名称 cell and the 合计 label are printed left of the 项目名称 header's own left edge.
  // Its values are scored by the snapshot case `einvoice-item-left-of-centred-header` (r207, redacted).
  it('reads the item table of r207, whose 项目名称 cell and 合计 label are drawn left of the centred header', () => {
    const doc = caseDoc('einvoice-item-left-of-centred-header');
    // The case really carries the quirk: both cells end left of where the header label starts.
    const header = doc.observations.find((o) => compact(o.text) === '项目名称');
    const item = doc.observations.find((o) => compact(o.text).startsWith('*交通运输服务*'));
    const total = doc.observations.find((o) => compact(o.text) === '合计');
    expect(header).toBeDefined();
    for (const left of [item, total]) {
      expect(left).toBeDefined();
      expect((left?.x ?? 0) + (left?.width ?? 0) / 2).toBeLessThan(header?.x ?? 0);
    }
    expect(dispatch(doc, LAYOUTS)).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', layout: 'einvoice', missing: [] });
  });

  // Its values are scored by the snapshot case `fixture-r208-einvoice-wrapped-item-name`.
  it('reads a 项目名称 wrapped onto a second line (r208) as the whole name', () => {
    const doc = caseDoc('fixture-r208-einvoice-wrapped-item-name');
    // The fixture really wraps the name: no row carries the whole of it, and the tail is a row of its own.
    const whole = '*交通运输服务*客运服务费(含高速费、停车费、预约调度费)';
    const lines = joinedRows(doc, 1, 5);
    expect(lines.some((row) => row.text.includes(whole))).toBe(false);
    expect(lines.some((row) => whole.includes(row.text) && row.text.length > 1)).toBe(true);

    const outcome = dispatch(doc, LAYOUTS);
    if (outcome.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(outcome)}`);
    expect(outcome.candidates.find((c) => c.key === 'itemName')?.value).toBe('*交通运输服务*客运服务费（含高速费、停车费、预约调度费）');
  });

  // The third shape the real corpus showed: a cell wider than its column. A 单价 printed to thirteen decimals reaches
  // back under 项目名称, and its centre falls left of its own header — so where the cell's centre is says nothing, and
  // the name cell would otherwise carry the price.
  it('keeps a 单价 too wide for its column out of the 项目名称 cell', () => {
    const doc = boxDoc([
      ['项目名称', 67.5, 700, 36], ['单价', 214.5, 700, 27], ['数量', 299.5, 700, 27], ['金额', 387.5, 700, 27], ['税率/征收率', 436.8, 700, 49.5], ['税额', 554.5, 700, 27],
      ['*交通运输服务*客运服务费', 16, 688, 106.6], ['34.1584158415842', 177, 688, 64.5], ['1', 322.3, 688, 4.2], ['31.55', 395.7, 688, 18.8], ['3%', 455.8, 688, 11.3], ['0.95', 567.9, 688, 14.6],
      ['合', 60.5, 676, 9], ['计', 105.5, 676, 9], ['¥31.55', 386.7, 676, 27.8], ['¥0.95', 558.9, 676, 23.6],
      ['价税合计(大写)', 49.5, 664, 72], ['(小写)', 408.5, 664, 36], ['¥32.50', 446, 664, 36.2],
    ]);
    // The row really carries the quirk: the price run starts left of where 单价 is printed, and its centre lands left
    // of that header, while the item name and the 合计 label start left of 项目名称.
    const price = doc.observations.find((o) => o.text.startsWith('34.'));
    expect((price?.x ?? 0) + (price?.width ?? 0) / 2).toBeLessThan(214.5);
    expect(price?.x).toBeLessThan(214.5);

    const values = Object.fromEntries(einvoice.parse(doc).candidates.map((c) => [c.key, c.value]));
    expect(values).toMatchObject({ itemName: '*交通运输服务*客运服务费', netAmount: '31.55', taxAmount: '0.95', totalAmount: '32.50' });
  });

  // A real face draws a value one text run per glyph (ADR-0003). Every anchor here is a span match, and a span that
  // satisfies the anchor is not yet the value: the fragments of a value satisfy it too.
  it('reads a 价税合计 drawn glyph by glyph as the whole amount, not as the fragment 0.00', () => {
    const doc = textDoc([['价税合计(大写)', '伍佰陆拾圆整', '(小写)', ...glyphs('¥560.00')]]);
    // The fixture really splits it: no single observation carries the amount.
    expect(doc.observations.some((o) => o.text.includes('560'))).toBe(false);
    const values = Object.fromEntries(einvoice.parse(doc).candidates.map((c) => [c.key, c.value]));
    expect(values['totalAmount']).toBe('560.00');
  });

  it('reads a 名称 drawn glyph by glyph as the whole company name, not as its first character', () => {
    const doc = textDoc([['名称:', ...glyphs('某某科技(上海)有限公司'), '名称:', ...glyphs('上海某某酒店管理有限公司')]]);
    expect(doc.observations.some((o) => o.text.length > 3)).toBe(false);
    const values = Object.fromEntries(einvoice.parse(doc).candidates.map((c) => [c.key, c.value]));
    // The two parties are printed on one baseline, so the widest reading must stop at the next label, not swallow it.
    expect(values['buyerName']).toBe('某某科技(上海)有限公司');
    expect(values['sellerName']).toBe('上海某某酒店管理有限公司');
  });

  it('recognises any valid 全电发票 regardless of tax class (m12, 办公用品 -> 招待费), and rejects non-invoices (m06)', () => {
    const supplies = dispatch(caseDoc('fixture-m12-office-supplies-invoice'), LAYOUTS);
    if (supplies.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(supplies)}`);
    expect(supplies).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice', missing: [] });
    const vals = Object.fromEntries(supplies.candidates.map((c) => [c.key, c.value]));
    expect(vals['itemName']).toBe('*办公用品*文具');
    expect(KINDS.vat_invoice.categoryLabel(vals)).toBe('招待费');
    expect(einvoice.recognise(caseDoc('fixture-m06-caocao-itinerary'))).toBe(false);
  });

  it('reads a 全电 QR payload (both compact and hyphenated dates); anything else is not one', () => {
    expect(readQr(AMAP_QR)).toEqual({ invoiceNumber: '26312000000101557402', issueDate: '2026-08-13', totalAmount: '69.19', invoiceType: '普票' });
    expect(readQr('01,31,,26312000000098127734,3640,20260822,,X')).toMatchObject({ totalAmount: '3640.00', invoiceType: '专票' });
    expect(readQr('01,32,,26117000000000003872,387.24,2026-10-13,,')).toEqual({ invoiceNumber: '26117000000000003872', issueDate: '2026-10-13', totalAmount: '387.24', invoiceType: '普票' });
    expect(readQr('https://example.com/not-an-invoice')).toBeNull();
  });

  it('a QR that agrees with the face adds its candidates and a note; one that disagrees is a note too, never a 待确认项', () => {
    const doc = caseDoc('fixture-m03-amap-invoice');

    const agreed = dispatch({ ...doc, codes: [AMAP_QR] }, LAYOUTS);
    if (agreed.outcome !== 'recognised') throw new Error('expected recognised');
    expect(agreed.candidates.filter((c) => c.source === QR_SOURCE).map((c) => c.key).sort()).toEqual(['invoiceNumber', 'invoiceType', 'issueDate', 'totalAmount']);
    expect(agreed.findings).toEqual([{ kind: 'advisory', code: 'qr_match', message: '二维码核对一致：发票号码、开票日期、价税合计、票种' }]);

    // A disagreement is reported and nothing more: the face stays the value, and no finding of a blocking kind is
    // raised (ADR-0017, amended). The QR is read, kept and shown; it judges nothing.
    const tampered = dispatch({ ...doc, codes: [AMAP_QR.replace('69.19', '96.19')] }, LAYOUTS);
    if (tampered.outcome !== 'recognised') throw new Error('expected recognised');
    expect(tampered.findings).toEqual([
      { kind: 'advisory', code: 'qr_differs', message: '二维码与票面不一致，仅作提示，以票面为准：价税合计 票面 69.19，二维码 96.19' },
    ]);
    expect(tampered.findings.every((f) => f.kind === 'advisory')).toBe(true);

    const unreadable = dispatch(doc, LAYOUTS);
    if (unreadable.outcome !== 'recognised') throw new Error('expected recognised');
    expect(unreadable.findings).toEqual([expect.objectContaining({ kind: 'advisory', code: 'qr_unreadable' })]);
  });

  it('reports a required slot it could not read as missing instead of guessing it', () => {
    const doc = caseDoc('fixture-m05-caocao-invoice');
    const withoutGross = { ...doc, observations: doc.observations.filter((o) => o.text !== '¥38.40') };
    expect(dispatch(withoutGross, LAYOUTS)).toMatchObject({ outcome: 'recognised', missing: ['totalAmount'] });
  });

  it('flags amounts that do not conserve as a validation finding', () => {
    const doc = caseDoc('fixture-m05-caocao-invoice');
    const altered = { ...doc, observations: doc.observations.map((o) => (o.text === '¥38.40' ? { ...o, text: '¥38.41' } : o)) };
    const outcome = dispatch(altered, LAYOUTS);
    expect(outcome).toMatchObject({ outcome: 'recognised', findings: expect.arrayContaining([expect.objectContaining({ kind: 'validation', code: 'total_not_conserved' })]) });
  });

  // QA regression: parent-class `*生产生活服务*住宿服务` beside spec/unit cells (`间`, `天`), `*生产生活服务*餐费`
  // beside unit cell (`项`), and wrapped `*生产生活服务*预订住宿` + `费` must recognise from the parsed table cell
  // rather than the raw joined row (where adjacent columns glue onto the description and wrapped tails are absent).
  it('recognises parent-class 住宿服务, 餐费 beside unit/spec cells, and wrapped 预订住宿费', () => {
    const makeParentInvoice = (itemRuns: readonly (readonly [string, number, number, number])[]) =>
      boxDoc([
        ['电子发票(普通发票)', 200, 760, 120],
        ['发票号码:26532000000012345678', 420, 760, 150],
        ['开票日期:2026年11月24日', 420, 744, 120],
        ['名称:测试采购方有限公司', 40, 720, 120],
        ['名称:测试酒店餐饮有限公司', 320, 720, 120],
        ['项目名称', 60, 690, 36], ['规格型号', 120, 690, 36], ['单位', 198, 690, 18], ['数量', 280, 690, 18], ['单价', 330, 690, 18], ['金额', 400, 690, 18], ['税率/征收率', 450, 690, 49], ['税额', 555, 690, 18],
        ...itemRuns,
        ['合', 60, 640, 9], ['计', 105, 640, 9], ['¥100.00', 395, 640, 36], ['¥6.00', 550, 640, 27],
        ['价税合计(大写)', 40, 620, 72], ['(小写)', 400, 620, 36], ['¥106.00', 440, 620, 36],
      ]);

    const hotelService = makeParentInvoice([
      ['*生产生活服务*住宿服务', 13, 675, 99], ['间', 120, 675, 9], ['天', 198, 675, 9], ['1', 286, 675, 6], ['100.00', 330, 675, 27], ['100.00', 400, 675, 27], ['6%', 467, 675, 14], ['6.00', 555, 675, 18],
    ]);
    const hotelOut = dispatch(hotelService, LAYOUTS);
    if (hotelOut.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(hotelOut)}`);
    expect(hotelOut).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice', missing: [] });
    const hotelVals = Object.fromEntries(hotelOut.candidates.map((c) => [c.key, c.value]));
    expect(hotelVals['itemName']).toBe('*生产生活服务*住宿服务');
    expect(KINDS.vat_invoice.categoryLabel(hotelVals)).toBe('住宿');

    const wrappedBooking = makeParentInvoice([
      ['*生产生活服务*预订住宿', 13, 675, 99], ['次', 198, 675, 9], ['1', 286, 675, 6], ['100.00', 330, 675, 27], ['100.00', 400, 675, 27], ['6%', 467, 675, 14], ['6.00', 555, 675, 18],
      ['费', 13, 663, 9],
    ]);
    const bookingOut = dispatch(wrappedBooking, LAYOUTS);
    if (bookingOut.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(bookingOut)}`);
    expect(bookingOut).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice', missing: [] });
    const bookingVals = Object.fromEntries(bookingOut.candidates.map((c) => [c.key, c.value]));
    expect(bookingVals['itemName']).toBe('*生产生活服务*预订住宿费');
    expect(KINDS.vat_invoice.categoryLabel(bookingVals)).toBe('住宿');

    const diningWithUnit = makeParentInvoice([
      ['*生产生活服务*餐费', 13, 675, 81], ['项', 198, 675, 9], ['1', 286, 675, 6], ['100.00', 330, 675, 27], ['100.00', 400, 675, 27], ['6%', 467, 675, 14], ['6.00', 555, 675, 18],
    ]);
    const diningOut = dispatch(diningWithUnit, LAYOUTS);
    if (diningOut.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(diningOut)}`);
    expect(diningOut).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice', missing: [] });
    const diningVals = Object.fromEntries(diningOut.candidates.map((c) => [c.key, c.value]));
    expect(diningVals['itemName']).toBe('*生产生活服务*餐费');
    expect(KINDS.vat_invoice.categoryLabel(diningVals)).toBe('招待费');

    const wrappedRideBooking = makeParentInvoice([
      ['*生产生活服务*代订车服', 13, 675, 108], ['个', 198, 675, 9], ['1.00', 280, 675, 18], ['100.00', 330, 675, 27], ['100.00', 400, 675, 27], ['6%', 467, 675, 14], ['6.00', 555, 675, 18],
      ['务费', 13, 663, 18],
    ]);
    const rideBookingOut = dispatch(wrappedRideBooking, LAYOUTS);
    if (rideBookingOut.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(rideBookingOut)}`);
    expect(rideBookingOut).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice', missing: [] });
    const rideBookingVals = Object.fromEntries(rideBookingOut.candidates.map((c) => [c.key, c.value]));
    expect(rideBookingVals['itemName']).toBe('*生产生活服务*代订车服务费');
    expect(KINDS.vat_invoice.categoryLabel(rideBookingVals)).toBe('市内交通');

    const bundledBeforeRideBooking = makeParentInvoice([
      ['*经纪代理服务*平台服务费', 13, 675, 110], ['次', 198, 675, 9], ['1', 286, 675, 6], ['10.00', 330, 675, 22], ['10.00', 400, 675, 22], ['6%', 467, 675, 14], ['0.60', 555, 675, 18],
      ['*生产生活服务*代订车服务费', 13, 655, 120], ['个', 198, 655, 9], ['1', 286, 655, 6], ['90.00', 330, 655, 22], ['90.00', 400, 655, 22], ['6%', 467, 655, 14], ['5.40', 555, 655, 18],
    ]);
    const bundledRideOut = dispatch(bundledBeforeRideBooking, LAYOUTS);
    if (bundledRideOut.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(bundledRideOut)}`);
    const bundledRideVals = Object.fromEntries(bundledRideOut.candidates.map((c) => [c.key, c.value]));
    expect(bundledRideVals['itemName']).toBe('*生产生活服务*代订车服务费');
    expect(KINDS.vat_invoice.categoryLabel(bundledRideVals)).toBe('市内交通');
    expect(bundledRideOut.findings).toContainEqual({
      kind: 'advisory',
      code: 'bundled_items',
      message: '这张发票还开了：*经纪代理服务*平台服务费，价税合计把它们一起算了。',
    });

    // Non-dining parent-class items are recognised as valid 全电发票 and default to 招待费 (ADR-0045), never misread as
    // accommodation or explicit dining.
    const nonDining = makeParentInvoice([
      ['*生产生活服务*餐饮服务设备', 13, 675, 108], ['台', 198, 675, 9], ['1', 286, 675, 6], ['100.00', 330, 675, 27], ['100.00', 400, 675, 27], ['6%', 467, 675, 14], ['6.00', 555, 675, 18],
    ]);
    const nonDiningOut = dispatch(nonDining, LAYOUTS);
    if (nonDiningOut.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(nonDiningOut)}`);
    const nonDiningVals = Object.fromEntries(nonDiningOut.candidates.map((c) => [c.key, c.value]));
    expect(nonDiningVals['itemName']).toBe('*生产生活服务*餐饮服务设备');
    expect(KINDS.vat_invoice.categoryLabel(nonDiningVals)).toBe('招待费');
  });

  // ADR-0045 parser regressions: split overlapping `税率 征收率` + `/` header, 3+ line wrapped 项目名称,
  // bundled fee before an explicit ride row, multi-page 数电票 totals/tables, and tax-exempt `***` tax cells.
  it('handles split overlapping rate headers, single-word rate headers, and 3-line wrapped item names without corrupting amounts', () => {
    const doc = caseDoc('einvoice-split-rate-header-3line-wrap');
    const out = dispatch(doc, LAYOUTS);
    if (out.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(out)}`);
    expect(out.missing).toEqual([]);
    expect(out.findings.filter((f) => f.kind === 'validation')).toEqual([]);
    expect(out.findings.filter((f) => f.code === 'bundled_items')).toEqual([]);
    const vals = factsOf(out).values;
    expect(vals).toMatchObject({
      itemName: '*酒*习酒君品酱香型白酒53度500ml（1瓶配1个礼袋）',
      netAmount: '547.79',
      taxAmount: '71.21',
      totalAmount: '619.00',
    });

    // Single-word fallback rate header (`税率`) works too without regressing full-span glyph-by-glyph `税率/征收率`.
    const singleWordRate = {
      ...doc,
      observations: doc.observations
        .filter((o) => o.text !== '/')
        .map((o) => (o.text === '税率 征收率' ? { ...o, text: '税率', raw: '税率' } : o)),
    };
    const singleOut = dispatch(singleWordRate, LAYOUTS);
    expect(singleOut).toMatchObject({ outcome: 'recognised', missing: [] });
    if (singleOut.outcome === 'recognised') expect(singleOut.findings.filter((f) => f.kind === 'validation')).toEqual([]);
  });

  it('prefers an explicit transport/accommodation row even when a discounted bundled fee row is printed first', () => {
    const doc = boxDoc([
      ['电子发票(普通发票)', 200, 760, 120],
      ['发票号码:26312000000104412881', 420, 760, 150],
      ['开票日期:2026年08月16日', 420, 744, 120],
      ['名称:某某科技(上海)有限公司', 40, 720, 120],
      ['名称:某某出行服务(上海)有限公司', 320, 720, 140],
      ['项目名称', 60, 690, 36], ['金额', 400, 690, 18], ['税率/征收率', 450, 690, 49], ['税额', 555, 690, 18],
      ['*经纪代理服务*平台服务费', 13, 675, 110], ['6.83', 400, 675, 22], ['6%', 467, 675, 14], ['0.41', 555, 675, 18],
      ['*经纪代理服务*平台服务费', 13, 660, 110], ['-1.00', 400, 660, 22], ['6%', 467, 660, 14], ['-0.06', 555, 660, 18],
      ['*运输服务*客运服务费', 13, 645, 99], ['41.55', 400, 645, 27], ['3%', 467, 645, 14], ['1.25', 555, 645, 18],
      ['合计', 60, 620, 18], ['¥47.38', 395, 620, 36], ['¥1.60', 550, 620, 27],
      ['价税合计(大写)', 40, 600, 72], ['(小写)', 400, 600, 36], ['¥48.98', 440, 600, 36],
    ]);
    const out = dispatch(doc, LAYOUTS);
    if (out.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(out)}`);
    const vals = factsOf(out).values;
    expect(vals['itemName']).toBe('*运输服务*客运服务费');
    expect(KINDS.vat_invoice.categoryLabel(vals)).toBe('市内交通');
    expect(out.findings).toContainEqual({
      kind: 'advisory',
      code: 'bundled_items',
      message: '这张发票还开了：*经纪代理服务*平台服务费，价税合计把它们一起算了。',
    });
  });

  it('reads multi-page 数电票 (page 2 total, 小计 directly above 合计 on final page, and page-1-scoped tax IDs)', () => {
    const pageObs = (page: number, runs: readonly (readonly [string, number, number, number])[], offset: number): TextObservation[] =>
      runs.map(([text, x, y, width], i) => ({ id: `p${page}.${offset + i + 1}`, page, x, y, width, height: 9, text, raw: text }));

    // Shape 1: Redacted 2-page passenger invoice with Page 2 价税合计（小写）; also inject a Page 2 18-char ID at the
    // exact same y as Page 1's buyer/seller to verify `parties()` scopes tax IDs strictly to Page 1.
    const multiDoc = caseDoc('einvoice-multipage-total-page2');
    const withPage2DecoyId: ParseDoc = {
      ...multiDoc,
      observations: [
        ...multiDoc.observations,
        { id: 'p2.decoy1', page: 2, x: 58, y: 730, width: 108, height: 9, text: '110101199001019999', raw: '110101199001019999' },
        { id: 'p2.decoy2', page: 2, x: 342, y: 730, width: 108, height: 9, text: '110101199002028888', raw: '110101199002028888' },
      ],
    };
    const out1 = dispatch(withPage2DecoyId, LAYOUTS);
    if (out1.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(out1)}`);
    expect(out1.missing).toEqual([]);
    expect(out1.findings.filter((f) => f.kind === 'validation')).toEqual([]);
    expect(out1.candidates.find((c) => c.key === 'totalAmount' && c.source === 'rule:vat_invoice/einvoice')).toMatchObject({
      value: '387.24',
      refs: [expect.objectContaining({ page: 2 })],
    });
    expect(factsOf(out1).values).toMatchObject({ buyerTaxId: '91110100XXXXXXXX0A', sellerTaxId: '91110100YYYYYYYY0B' });

    // Shape 2: Multi-page goods list where Page 1 ends with 小计, and Page 2 prints repeated 项目名称, remaining items,
    // its own page 小计, and grand 合计 directly below 小计 (standard Golden Tax Phase IV final-page layout).
    const splitItems: ParseDoc = {
      mediaType: 'pdf',
      pageCount: 2,
      codes: [],
      observations: [
        ...pageObs(1, [
          ['电子发票(普通发票)', 200, 760, 120],
          ['发票号码:26117000000000009992', 420, 760, 150],
          ['开票日期:2026年11月03日', 420, 744, 120],
          ['名称:某某科技(北京)有限公司', 40, 720, 120],
          ['名称:北京某某食品有限公司', 320, 720, 120],
          ['项目名称', 60, 690, 36], ['金额', 400, 690, 18], ['税率/征收率', 450, 690, 49], ['税额', 555, 690, 18],
          ['*食品*礼盒一', 13, 675, 80], ['100.00', 400, 675, 27], ['13%', 467, 675, 14], ['13.00', 555, 675, 22],
          ['小', 55.5, 640, 9], ['计', 98.6, 640, 9], ['¥100.00', 396.6, 640, 34], ['¥13.00', 548.5, 640, 29],
          ['开票人:某某', 55, 20, 50],
        ], 0),
        ...pageObs(2, [
          ['项目名称', 60, 690, 36], ['金额', 400, 690, 18], ['税率/征收率', 450, 690, 49], ['税额', 555, 690, 18],
          ['*食品*礼盒二', 13, 675, 80], ['200.00', 400, 675, 27], ['13%', 467, 675, 14], ['26.00', 555, 675, 22],
          ['小', 55.5, 650, 9], ['计', 98.6, 650, 9], ['¥200.00', 396.6, 650, 34], ['¥26.00', 548.5, 650, 29],
          ['合', 55.5, 632, 9], ['计', 98.6, 632, 9], ['¥300.00', 396.6, 632, 34], ['¥39.00', 548.5, 632, 29],
          ['价税合计(大写)', 36.3, 610, 82], ['(小写)', 396.8, 610, 40], ['¥339.00', 438.8, 610, 34],
        ], 0),
      ],
    };
    const out2 = dispatch(splitItems, LAYOUTS);
    if (out2.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(out2)}`);
    expect(out2.missing).toEqual([]);
    expect(out2.findings.filter((f) => f.kind === 'validation')).toEqual([]);
    expect(factsOf(out2).values).toMatchObject({ itemName: '*食品*礼盒一', netAmount: '300.00', taxAmount: '39.00', totalAmount: '339.00' });
    expect(out2.findings).toContainEqual(expect.objectContaining({ kind: 'advisory', code: 'bundled_items' }));
  });

  it('reads tax-exempt *** tax cells as 0.00 with derived rule source while still enforcing exact-cent conservation', () => {
    const exempt = (gross: string) =>
      boxDoc([
        ['电子发票(普通发票)', 200, 760, 120],
        ['发票号码:26117000000000009993', 420, 760, 150],
        ['开票日期:2026年11月04日', 420, 744, 120],
        ['名称:某某科技(北京)有限公司', 40, 720, 120],
        ['名称:北京某某农产品有限公司', 320, 720, 120],
        ['项目名称', 60, 690, 36], ['金额', 400, 690, 18], ['税率/征收率', 450, 690, 49], ['税额', 555, 690, 18],
        ['*食品*水果礼盒', 13, 675, 80], ['120.00', 400, 675, 27], ['免税', 467, 675, 18], ['***', 555, 675, 18],
        ['合计', 60, 640, 18], ['¥120.00', 395, 640, 36], ['***', 555, 640, 18],
        ['价税合计(大写)', 40, 620, 72], ['(小写)', 400, 620, 36], [gross, 440, 620, 36],
      ]);

    const ok = dispatch(exempt('¥120.00'), LAYOUTS);
    if (ok.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(ok)}`);
    expect(ok.missing).toEqual([]);
    expect(ok.findings.filter((f) => f.kind === 'validation')).toEqual([]);
    expect(ok.candidates.find((c) => c.key === 'taxAmount')).toMatchObject({
      value: '0.00',
      source: 'rule:vat_invoice/einvoice.tax_exempt',
      evidence: 'derived',
    });
    expect(factsOf(ok).origins['taxAmount']).toBe('derived');

    const broken = dispatch(exempt('¥126.00'), LAYOUTS);
    expect(broken).toMatchObject({
      outcome: 'recognised',
      findings: expect.arrayContaining([expect.objectContaining({ kind: 'validation', code: 'total_not_conserved' })]),
    });
  });
});

// A one-column text document, one line per visual row, top to bottom. A line given as several strings is drawn as
// several text runs on that row, edge to edge — what a real face does with a label apart from its value, and with a
// value drawn one run per glyph.
function textDoc(lines: readonly (string | readonly string[])[]): ParseDoc {
  const observations: TextObservation[] = [];
  for (const [i, line] of lines.entries()) {
    let x = 40;
    for (const text of typeof line === 'string' ? [line] : line) {
      const width = text.length * 9;
      observations.push({ id: `p1.${observations.length + 1}`, page: 1, x, y: 800 - i * 20, width, height: 12, text, raw: text });
      x += width;
    }
  }
  return { mediaType: 'pdf', pageCount: 1, codes: [], observations };
}

const glyphs = (text: string) => [...text];

// A document of placed text runs: `[text, x, y, width]` in PDF user space, for a table whose cells are wider or
// narrower than the header they belong under.
function boxDoc(runs: readonly (readonly [string, number, number, number])[]): ParseDoc {
  const observations = runs.map(([text, x, y, width], i) => ({ id: `p1.${i + 1}`, page: 1, x, y, width, height: 9, text, raw: text }));
  return { mediaType: 'pdf', pageCount: 1, codes: [], observations };
}
