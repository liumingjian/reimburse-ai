import { describe, expect, it, vi } from 'vitest';
import { KINDS } from '../../kind-policy';
import { dispatch, type Recognised } from '../dispatch';
import type { ParseDoc, TextObservation } from '../doc';
import { caseDoc, huazhuStay } from '../testing/snapshot-cases';
import { LAYOUTS } from '.';
import { labelled } from './labelled';

// Ported from 50931a3:kernel/test/parse.test.mjs (REFERENCES, the `hotel_folio` case: a folio is a reference material with no
// invoice identity whose stay dates are candidates) and the folio half of 50931a3:kernel/test/events.test.mjs
// ('住宿：入住日期来自结账单…'), on the real text layer of @baox/fixtures m02. #212: recognition is on the folio's own
// labels, not a chain name, and a photo's values are read by position from their labels (r210 and the synthetic docs).
// m02 and r210 are read from their snapshot cases (`../snapshots/fixture-*`, which also score their values): no pdfjs,
// no OCR.

vi.mock('unpdf', () => {
  throw new Error('a layout test loaded pdfjs: read the document from a snapshot case');
});
vi.mock('../ocr', () => {
  throw new Error('a layout test loaded OCR: read the document from a snapshot case');
});

const folioDoc = () => caseDoc('fixture-m02-hotel-folio');
const SOURCE = 'rule:hotel_folio/labelled';

function recognised(doc: ParseDoc): Recognised {
  const outcome = dispatch(doc, LAYOUTS);
  if (outcome.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(outcome)}`);
  return outcome;
}
const values = (outcome: Recognised) => Object.fromEntries(outcome.candidates.map((c) => [c.key, c.value]));
const edit = (doc: ParseDoc, from: string, to: string | null): ParseDoc => ({
  ...doc,
  observations: doc.observations.flatMap((o) => (o.text !== from ? [o] : to === null ? [] : [{ ...o, text: to, raw: to }])),
});

// A photographed folio as OCR returns it: every label and every value its own box, 40px text on rows 60px apart, values
// a column (300px) right of their labels. `rows` are `[label, value]`; a null value prints the label alone.
const H = 40;
const PITCH = 60;
function photo(rows: readonly (readonly [string, string | null])[], extra: readonly TextObservation[] = []): ParseDoc {
  const observations: TextObservation[] = [box('结账单', 200, 1000)];
  rows.forEach(([label, value], i) => {
    const y = 900 - i * PITCH;
    observations.push(box(label, 40, y));
    if (value !== null) observations.push(box(value, 340, y));
  });
  observations.push(...extra);
  return { mediaType: 'image', pageCount: 1, observations: observations.map((o, n) => ({ ...o, id: `p1.${n}` })), codes: [] };
}
function box(text: string, x: number, y: number, height = H): TextObservation {
  return { id: '', page: 1, x, y, width: text.length * height, height, text, raw: text };
}
const STAY = (checkIn: string | null, checkOut: string | null) =>
  [
    ['房号', '0816'],
    ['入住日期', checkIn],
    ['离店日期', checkOut],
    ['消费合计', '3,640.00'],
  ] as const;

describe('hotel_folio/labelled on the PDF text layer', () => {
  // Every value m02 reads as is scored by its snapshot case (`fixture-m02-hotel-folio`).
  it('recognises m02 as a folio, a reference material with its stay dates and no invoice identity', () => {
    const outcome = recognised(folioDoc());
    expect(outcome).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', parserVersion: labelled.version, kindLabel: '酒店结账单', missing: [], findings: [] });
    expect(KINDS.hotel_folio.role).toBe('reference');
    // Not an invoice: no invoice number, so it never takes part in 发票占用 (invoice occupancy) or duplicates.
    expect(outcome.candidates.some((c) => c.key === 'invoiceNumber')).toBe(false);
    for (const c of outcome.candidates) expect(c).toMatchObject({ source: SOURCE, evidence: 'explicit', parserVersion: labelled.version });
    expect(outcome.candidates.find((c) => c.key === 'checkIn')?.refs).toEqual([{ page: 1, observationIds: [expect.stringMatching(/^p1\.\d+$/)], text: '入住日期：2026-08-09' }]);
    expect(KINDS.hotel_folio.categoryLabel(values(outcome))).toBe('住宿');
    expect(KINDS.hotel_folio.event(values(outcome))).toBeNull();
  });

  it('does not recognise the hotel invoice (m01), and the e-invoice layout does not recognise the folio', () => {
    expect(labelled.recognise(caseDoc('fixture-m01-hotel-invoice'))).toBe(false);
    expect(recognised(folioDoc()).layout).toBe('labelled');
  });

  it('recognises a folio of any chain: no chain name takes part in recognition', () => {
    const other = recognised(edit(folioDoc(), '全季酒店(上海某某店)', '汉庭酒店(上海某某店)'));
    expect(values(other)).toMatchObject({ hotelName: '汉庭酒店(上海某某店)', checkIn: '2026-08-09', checkOut: '2026-08-22' });
    const unnamed = recognised(edit(folioDoc(), '全季酒店(上海某某店)', null));
    expect(unnamed.missing).toEqual([]);
    expect(values(unnamed)).not.toHaveProperty('hotelName');
  });

  it('never derives a check-out date from the check-in date and the night count', () => {
    const outcome = recognised(edit(folioDoc(), '离店日期:2026-08-22', '离店日期:'));
    expect(outcome.missing).toEqual(['checkOut']);
    expect(outcome.candidates.some((c) => c.key === 'checkOut')).toBe(false);
  });

  it('flags dates that disagree with the night count, and charges that do not add up to the total', () => {
    const nights = recognised(edit(folioDoc(), '天数:13', '天数:12'));
    expect(nights.findings).toEqual([expect.objectContaining({ kind: 'validation', code: 'nights_mismatch' })]);

    const doc = folioDoc();
    const total = recognised({ ...doc, observations: doc.observations.map((o) => (o.id === 'p1.52' ? { ...o, text: '3641.00', raw: '3641.00' } : o)) });
    expect(total.findings).toEqual([expect.objectContaining({ kind: 'validation', code: 'charges_not_conserved' })]);
  });
});

describe('hotel_folio/labelled recognition anchors', () => {
  it('needs check-in, check-out and the total, and neither the 结账单 title nor 房号', () => {
    expect(recognised(photo(STAY('2026-08-09', '2026-08-22'))).layout).toBe('labelled');
    for (const label of ['入住日期', '离店日期', '消费合计']) {
      const doc = photo(STAY('2026-08-09', '2026-08-22').filter(([l]) => l !== label));
      expect(dispatch(doc, LAYOUTS), label).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
    }
    const untitled = photo(STAY('2026-08-09', '2026-08-22'));
    expect(recognised({ ...untitled, observations: untitled.observations.filter((o) => o.text !== '结账单') }).layout).toBe('labelled');
    expect(recognised(photo(STAY('2026-08-09', '2026-08-22').filter(([l]) => l !== '房号'))).layout).toBe('labelled');
  });

  it('takes each field under any label hotels print for it', () => {
    const doc = photo([
      ['房间号', '0816'],
      ['到店日期', '2026-08-09'],
      ['退房日期', '2026-08-22'],
      ['收费', '3,640.00'],
    ]);
    expect(values(recognised(doc))).toEqual({ roomNumber: '0816', checkIn: '2026-08-09', checkOut: '2026-08-22', folioTotal: '3640.00' });
  });

  it('recognises cross-brand Chinese and English label synonyms without colliding with dining receipts', () => {
    const chinese = photo([
      ['客人姓名', '王明'],
      ['客房号', '1508'],
      ['进店时间', '2026-08-09'],
      ['退房时间', '2026-08-12'],
      ['晚数', '3晚'],
      ['房费单价', '420.00'],
      ['账单合计', '1,260.00'],
      ['已付金额', '1,260.00'],
    ]);
    expect(recognised(chinese)).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', missing: [], findings: [] });
    expect(values(recognised(chinese))).toEqual({
      guestName: '王明',
      roomNumber: '1508',
      checkIn: '2026-08-09',
      checkOut: '2026-08-12',
      nights: '3',
      roomRate: '420.00',
      folioTotal: '1260.00',
      paidAmount: '1260.00',
    });

    for (const [checkInLabel, checkOutLabel, totalLabel] of [
      ['入住时间', '离店时间', '总计'],
      ['进店日期', '离店时间', '消费总额'],
      ['到店时间', '退房时间', '应收合计'],
      ['抵店时间', '退房日期', '实付合计'],
    ] as const) {
      const doc = photo([
        [checkInLabel, '2026-08-09'],
        [checkOutLabel, '2026-08-11'],
        [totalLabel, '580.00'],
      ]);
      const outcome = recognised(doc);
      expect(outcome, `${checkInLabel}/${checkOutLabel}/${totalLabel}`).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', missing: [], findings: [] });
      expect(values(outcome)).toMatchObject({ checkIn: '2026-08-09', checkOut: '2026-08-11', folioTotal: '580.00' });
    }

    const englishRows = [
      ['Guest Name', 'Li Wei'],
      ['Room No.', '2205'],
      ['Check-in', '2026-08-09'],
      ['Check-out', '2026-08-11'],
      ['Nights', '2'],
      ['Room Rate', '520.00'],
      ['Total', '1,040.00'],
      ['Paid Amount', '1,040.00'],
    ] as const;
    const english: ParseDoc = {
      mediaType: 'image',
      pageCount: 1,
      codes: [],
      observations: [
        box('结账单', 200, 1000),
        ...englishRows.flatMap(([label, value], i) => {
          const y = 900 - i * PITCH;
          return [
            { ...box(label, 40, y), width: label.length * (H / 2) },
            { ...box(value, 340, y), width: value.length * (H / 2) },
          ];
        }),
      ].map((o, n) => ({ ...o, id: `p1.${n}` })),
    };
    expect(values(recognised(english))).toEqual({
      guestName: 'LiWei',
      roomNumber: '2205',
      checkIn: '2026-08-09',
      checkOut: '2026-08-11',
      nights: '2',
      roomRate: '520.00',
      folioTotal: '1040.00',
      paidAmount: '1040.00',
    });

    const lowercase = photo([
      ['check-in:2026-08-09', null],
      ['check-out:2026-08-11', null],
      ['total:580.00', null],
    ]);
    expect(values(recognised(lowercase))).toEqual({ checkIn: '2026-08-09', checkOut: '2026-08-11', folioTotal: '580.00' });
  });

  it('keeps colonless inline totals and bare 到达/离开/合计 receipts unrecognised', () => {
    const noColon = photo([
      ['入住日期：2026-08-09', null],
      ['离店日期：2026-08-11', null],
      ['消费合计 398.00', null],
    ]);
    expect(dispatch(noColon, LAYOUTS)).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

    const bareWords = {
      ...photo([
        ['到达 2026-08-09', null],
        ['离开 2026-08-22', null],
        ['合计 3640.00', null],
      ]),
    };
    const receiptDoc = { ...bareWords, observations: bareWords.observations.map((o) => (o.text === '结账单' ? { ...o, text: '某某商务宾馆', raw: '某某商务宾馆' } : o)) };
    expect(labelled.recognise(receiptDoc)).toBe(false);
    expect(dispatch(receiptDoc, LAYOUTS)).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
  });

  it('reads several fields from one run, splitting only where a label follows', () => {
    const doc = photo([
      ['入住日期:2026-08-09,房号:0816入住13天', null],
      ['离店日期:2026-08-22;房价:280.00/间/天', null],
      ['消费合计:3,640.00元', null],
    ]);
    expect(values(recognised(doc))).toEqual({ checkIn: '2026-08-09', roomNumber: '0816', checkOut: '2026-08-22', roomRate: '280.00', folioTotal: '3640.00' });
  });

  it('never recognises a restaurant checkout slip or a folio stripped of its accommodation labels', () => {
    const restaurant = photo([
      ['桌号', 'A12'],
      ['人数', '4'],
      ['合计', '386.00'],
    ]);
    expect(labelled.recognise(restaurant)).toBe(false);
    expect(dispatch(restaurant, LAYOUTS)).toMatchObject({ outcome: 'recognised', kind: 'dining_receipt' });
    const stripped = folioDoc().observations.filter((o) => !/^(入住日期|离店日期|房号|消费合计)/.test(o.text));
    expect(dispatch({ ...folioDoc(), observations: stripped }, LAYOUTS)).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
  });

  it('anchors on the label itself, not on a longer word that starts with it', () => {
    const renamed = (from: string, to: string) => photo(STAY('2026-08-09', '2026-08-22').map(([label, value]) => [label === from ? to : label, value] as const));
    expect(dispatch(renamed('离店日期', '离店日期时间'), LAYOUTS)).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
    expect(dispatch(renamed('消费合计', '消费合计金额'), LAYOUTS)).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
    // The label with its colon, alone or with its value in one run, is still the label.
    expect(values(recognised(renamed('房号', '房号:')))).toMatchObject({ roomNumber: '0816' });
    const joined = photo(STAY('2026-08-09', '2026-08-22').map(([label, value]) => (label === '房号' ? (['房号：0816', null] as const) : ([label, value] as const))));
    expect(values(recognised(joined))).toMatchObject({ roomNumber: '0816' });
  });

  it('never takes a longer word that starts with a label as that label', () => {
    // 房号类型 sits above 房号 on the page and comes first in reading order; the 房号 value is still the real label's.
    const doc = photo(STAY('2026-08-09', '2026-08-22'), [box('房号类型', 40, 960), box('大床房', 340, 960)]);
    const firstWord = { ...doc, observations: [...doc.observations.slice(-2), ...doc.observations.slice(0, -2)] };
    expect(values(recognised(firstWord))).toMatchObject({ roomNumber: '0816' });
  });
});

describe('hotel_folio/labelled reads each value by position from its label', () => {
  it('reads the value right of the label within its row band, with both boxes as evidence', () => {
    const outcome = recognised(photo(STAY('2026-08-09', '2026-08-22')));
    expect(values(outcome)).toEqual({ roomNumber: '0816', checkIn: '2026-08-09', checkOut: '2026-08-22', folioTotal: '3640.00' });
    expect(outcome.missing).toEqual([]);
    expect(outcome.candidates.find((c) => c.key === 'checkIn')?.refs).toEqual([{ page: 1, observationIds: ['p1.3', 'p1.4'], text: '入住日期 2026-08-09' }]);
  });

  it('tolerates mild photo line misalignment without taking a value from the neighbouring row', () => {
    // On a photo whose rows sit 1.5*H apart, 0.6*H below the label's centre is still clearly closer to its own row,
    // while 0.85*H crosses past the midpoint toward the neighbouring row and stays missing.
    const mild = photo(STAY('2026-08-09', null), [box('2026-08-22', 340, 900 - 2 * PITCH - 0.6 * H)]);
    expect(values(recognised(mild))).toMatchObject({ checkOut: '2026-08-22' });
    const tooFar = photo(STAY('2026-08-09', null), [box('2026-08-22', 340, 900 - 2 * PITCH - 0.85 * H)]);
    expect(recognised(tooFar).missing).toEqual(['checkOut']);
    // On an isolated bottom row with no neighbouring label below, mild photo tilt up to 0.75*H still pairs.
    const tiltedTotal = photo(
      [
        ['房号', '0816'],
        ['入住日期', '2026-08-09'],
        ['离店日期', '2026-08-22'],
        ['消费合计', null],
      ],
      [box('3,640.00', 500, 900 - 3 * PITCH - 0.75 * H)],
    );
    expect(values(recognised(tiltedTotal))).toMatchObject({ folioTotal: '3640.00' });
    // On a PDF text layer, baselines stay strict at 0.5*H.
    const pdfDoc: ParseDoc = { ...mild, mediaType: 'pdf' };
    expect(recognised(pdfDoc).missing).toEqual(['checkOut']);
  });

  it('tolerates slight horizontal OCR box overlap without grabbing values across another label', () => {
    // Label box `入住日期` spans x=40..200; OCR padded value box starts at x=194 (0.15*H overlap).
    const overlapped = photo(STAY(null, '2026-08-22'), [box('2026-08-09', 40 + 4 * H - 0.15 * H, 900 - PITCH)]);
    expect(values(recognised(overlapped))).toMatchObject({ checkIn: '2026-08-09' });

    // Two-column folio: 入住日期 on the left has no value; it must never jump over 离店日期 to steal 2026-08-22.
    const twoCol: ParseDoc = {
      mediaType: 'image',
      pageCount: 1,
      codes: [],
      observations: [
        box('结账单', 200, 1000),
        box('入住日期', 40, 840),
        box('离店日期', 420, 840),
        box('2026-08-22', 620, 840),
        box('消费合计', 40, 760),
        box('3,640.00', 260, 760),
      ].map((o, n) => ({ ...o, id: `p1.${n}` })),
    };
    const outcome = recognised(twoCol);
    expect(outcome.missing).toEqual(['checkIn']);
    expect(values(outcome)).toEqual({ checkOut: '2026-08-22', folioTotal: '3640.00' });
  });

  it('else reads the box directly below the label, within one text height of gap', () => {
    const below = (gap: number) =>
      photo(
        [
          ['房号', '0816'],
          ['消费合计', '3640.00'],
          ['入住日期', '2026-08-09'],
        ],
        [box('离店日期', 40, 500), box('2026-08-22', 40, 500 - gap - H)],
      );
    expect(values(recognised(below(0.9 * H)))).toMatchObject({ checkOut: '2026-08-22' });
    expect(recognised(below(1.2 * H)).missing).toEqual(['checkOut']);
  });

  it('drops one leading colon from a value read beside or below its label, for every field (#447)', () => {
    // The 华住 text layer prints the label alone and its colon with the value as one run: `入住日期` then `： 2026-08-09`.
    const beside = photo([
      ['房间号', '： 0816'],
      ['入住日期', '： 2026-08-09'],
      ['离店日期', ':2026-08-22'],
      ['消费合计', '：3,640.00'],
    ]);
    expect(values(recognised(beside))).toEqual({ roomNumber: '0816', checkIn: '2026-08-09', checkOut: '2026-08-22', folioTotal: '3640.00' });
    const below = photo(
      [
        ['房号', '0816'],
        ['消费合计', '3640.00'],
        ['入住日期', '2026-08-09'],
      ],
      [box('离店日期', 40, 500), box('： 2026-08-22', 40, 500 - 0.5 * H - H)],
    );
    expect(values(recognised(below))).toMatchObject({ checkOut: '2026-08-22' });
  });

  it('reads a colon with no value after it as no value, and drops only one colon', () => {
    expect(recognised(photo(STAY('：', '2026-08-22'))).missing).toEqual(['checkIn']);
    expect(recognised(photo(STAY('：：2026-08-09', '2026-08-22'))).missing).toEqual(['checkIn']);
  });

  it('never reads another label as a value', () => {
    // 入住日期 has no value on its row; the box below it is the 离店日期 label, which is not its value.
    const doc = photo(
      [
        ['房号', '0816'],
        ['消费合计', '3640.00'],
        ['入住日期', null],
      ],
      [box('离店日期', 40, 900 - 3 * PITCH), box('2026-08-22', 340, 900 - 3 * PITCH)],
    );
    const outcome = recognised(doc);
    expect(outcome.missing).toEqual(['checkIn']);
    expect(values(outcome)).toMatchObject({ checkOut: '2026-08-22' });
  });
});

describe('hotel_folio/labelled date shapes', () => {
  it.each([
    ['2026-08-09', '2026-08-09'],
    ['2026/08/09', '2026-08-09'],
    ['2026/8/9', '2026-08-09'],
    ['2026.08.09', '2026-08-09'],
    ['2026年8月9日', '2026-08-09'],
    ['20260809', '2026-08-09'],
    ['2026-0809', '2026-08-09'],
    ['202608-09', '2026-08-09'],
    ['2026-08-09 14:30', '2026-08-09'],
    ['2026-08-09 14:30:05', '2026-08-09'],
    ['2026-08-09T09:15:00', '2026-08-09'],
    ['2026-08-09 9:05', '2026-08-09'],
    ['2026/08/09 14:30', '2026-08-09'],
    ['2026/8/9 14:30:00', '2026-08-09'],
    ['2026.08.09 08:00', '2026-08-09'],
    ['2026年08月09日 14:30', '2026-08-09'],
    ['20260809 14:30:00', '2026-08-09'],
  ])('reads %s as %s', (printed, date) => {
    expect(values(recognised(photo(STAY(printed, '2026-08-22'))))).toMatchObject({ checkIn: date });
  });

  it.each([
    '09/08/2026', '2026-8-9', '26-08-09', '2026-02-30', '20260230', '2026年08月09', '入住 2026-08-09',
    '2026-02-30 14:30', '2026-08-09 24:00', '2026-08-09 14:60', '2026-08-09 14:30:60',
  ])('leaves %s missing: no looser pattern, no scoring', (printed) => {
    const outcome = recognised(photo(STAY(printed, '2026-08-22')));
    expect(outcome.missing).toEqual(['checkIn']);
    expect(outcome.candidates.some((c) => c.key === 'checkIn')).toBe(false);
  });

  it('keeps same-day, reversed-date, and nights-mismatch checks intact on timestamped stay dates', () => {
    const sameDay = recognised(photo(STAY('2026-08-09 01:15', '2026-08-09 12:00')));
    expect(values(sameDay)).toMatchObject({ checkIn: '2026-08-09', checkOut: '2026-08-09' });
    expect(sameDay.findings).toEqual([expect.objectContaining({ kind: 'advisory', code: 'same_day_stay' })]);

    const reversed = recognised(photo(STAY('2026-08-11 14:00', '2026-08-09 12:00')));
    expect(reversed.findings).toEqual([expect.objectContaining({ kind: 'validation', code: 'dates_reversed' })]);

    const mismatch = recognised(photo([...STAY('2026-08-09 14:00', '2026-08-11 12:00'), ['天数', '3']]));
    expect(mismatch.findings).toEqual([expect.objectContaining({ kind: 'validation', code: 'nights_mismatch' })]);
  });

  it('back-calculates nothing: no check-in from 天数, no 天数 from the dates', () => {
    const doc = photo([...STAY(null, '2026-08-22'), ['天数', '13']]);
    const outcome = recognised(doc);
    expect(outcome.missing).toEqual(['checkIn']);
    expect(outcome.candidates.map((c) => c.key).sort()).toEqual(['checkOut', 'folioTotal', 'nights', 'roomNumber']);
    expect(values(recognised(photo(STAY('2026-08-09', '2026-08-22'))))).not.toHaveProperty('nights');
  });

  it.each([
    ['入离日期', '2026-08-09 至 2026-08-22'],
    ['住离日期', '2026/08/09 - 2026/08/22'],
    ['入住/离店日期', '2026-08-09 ~ 2026-08-22'],
    ['入离时间', '2026-08-09 14:00 至 2026-08-22 12:00'],
    ['抵离日期', '2026-08-09-2026-08-22'],
    ['Stay Dates', '2026-08-09 to 2026-08-22'],
    ['Check-in/Check-out', '2026.08.09-2026.08.22'],
    ['入住日期', '2026-08-09 至 2026-08-22'],
  ] as const)('reads single-field stay range %s: %s and reads hotelName above it', (label, range) => {
    const doc = photo(
      [
        [`${label}：${range}`, null],
        ['消费总额：3,640.00', null],
      ],
      [box('锦江之星酒店(上海某某店)', 40, 960)],
    );
    const outcome = recognised(doc);
    expect(outcome).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', missing: [], findings: [] });
    expect(values(outcome)).toEqual({
      hotelName: '锦江之星酒店(上海某某店)',
      checkIn: '2026-08-09',
      checkOut: '2026-08-22',
      folioTotal: '3640.00',
    });
  });

  it('rejects invalid dates in a single-field range, never derives missing dates from nights, and enforces stay checks', () => {
    const invalidEnd = recognised(photo([
      ['入离日期：2026-08-09 至 2026-02-30', null],
      ['天数：13', null],
      ['消费合计：3,640.00', null],
    ]));
    expect(invalidEnd.missing).toContain('checkOut');
    expect(values(invalidEnd)).not.toHaveProperty('checkOut');

    const oneDateOnly = recognised(photo([
      ['入离日期：2026-08-09', null],
      ['天数：13', null],
      ['消费合计：3,640.00', null],
    ]));
    expect(oneDateOnly.missing).toEqual(['checkIn', 'checkOut']);

    const sameDay = recognised(photo([
      ['入离日期：2026-08-09 至 2026-08-09', null],
      ['账单合计：380.00', null],
    ]));
    expect(sameDay.findings).toEqual([expect.objectContaining({ kind: 'advisory', code: 'same_day_stay' })]);

    const reversed = recognised(photo([
      ['入离日期：2026-08-13 至 2026-08-11', null],
      ['账单合计：380.00', null],
    ]));
    expect(reversed.findings).toEqual([expect.objectContaining({ kind: 'validation', code: 'dates_reversed' })]);

    const mismatch = recognised(photo([
      ['入离日期：2026-08-09 至 2026-08-11', null],
      ['晚数：3', null],
      ['账单合计：380.00', null],
    ]));
    expect(mismatch.findings).toEqual([expect.objectContaining({ kind: 'validation', code: 'nights_mismatch' })]);
  });
});

describe('hotel_folio/labelled date order (#448)', () => {
  // The real 华住 结账单 (入住 2026-08-11, 离店 2026-08-13 as printed) with its stay dates reprinted (`huazhuStay`).
  it('keeps a same-day stay as printed and adds a non-blocking advisory to check the original', () => {
    const outcome = recognised(huazhuStay('2026-07-03', '2026-07-03'));
    expect(outcome.missing).toEqual([]);
    expect(values(outcome)).toMatchObject({ checkIn: '2026-07-03', checkOut: '2026-07-03' });
    expect(values(outcome)).not.toHaveProperty('nights');
    expect(outcome.findings).toEqual([{ kind: 'advisory', code: 'same_day_stay', message: '入住与离店同日（2026-07-03），可能为凌晨入住，请核对原件。' }]);
  });

  it('blocks a 离店 earlier than 入住, keeping both dates as printed', () => {
    const outcome = recognised(huazhuStay('2026-08-13', '2026-08-11'));
    expect(values(outcome)).toMatchObject({ checkIn: '2026-08-13', checkOut: '2026-08-11' });
    expect(outcome.findings).toEqual([{ kind: 'validation', code: 'dates_reversed', message: '离店日期 2026-08-11 早于入住日期 2026-08-13，日期颠倒。' }]);
  });

  it('flags neither on a normal stay, nor when a date is missing', () => {
    expect(recognised(huazhuStay('2026-08-11', '2026-08-12')).findings).toEqual([]);
    const oneDate = recognised(huazhuStay('2026-08-11', '无'));
    expect(oneDate.missing).toEqual(['checkOut']);
    expect(oneDate.findings).toEqual([]);
  });
});

describe('hotel_folio/labelled on the r210 photo', () => {
  // The OCR boxes of the photo as captured (`fixture-r210-hotel-folio-photo`, whose case scores the values: printed as
  // 2026/08/09 and 2026年08月22日). Here: each value's evidence is its label's box and its own.
  it('reads the stay dates of a photographed folio whose labels and values are separate boxes', () => {
    const outcome = recognised(caseDoc('fixture-r210-hotel-folio-photo'));
    expect(outcome).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', missing: [], findings: [] });
    for (const key of ['checkIn', 'checkOut', 'folioTotal']) expect(outcome.candidates.find((c) => c.key === key)?.refs[0]?.observationIds).toHaveLength(2);
  });
});

describe('hotel_folio/labelled on OTA 消费明细 PDFs (QA regression)', () => {
  function otaFolio(paidCell: string, dateRange = '2026-11-09至 2026-11-10'): ParseDoc {
    const h = 10;
    const obs: TextObservation[] = [
      { id: 'p1.1', page: 1, x: 266, y: 722, width: 64, height: 16, text: '消费明细', raw: '消费明细' },
      { id: 'p1.2', page: 1, x: 36, y: 511, width: 250, height: h, text: '酒店名称:测试和平国际酒店(测试店)', raw: '酒店名称：测试和平国际酒店(测试店)' },
      { id: 'p1.3', page: 1, x: 36, y: 495, width: 170, height: h, text: `入住日期: ${dateRange}`, raw: `入住日期： ${dateRange}` },
      { id: 'p1.4', page: 1, x: 64, y: 459, width: 40, height: h, text: '房型名称', raw: '房型名称' },
      { id: 'p1.5', page: 1, x: 174, y: 459, width: 20, height: h, text: '数量', raw: '数量' },
      { id: 'p1.6', page: 1, x: 276, y: 459, width: 20, height: h, text: '原价', raw: '原价' },
      { id: 'p1.7', page: 1, x: 368, y: 459, width: 40, height: h, text: '优惠金额', raw: '优惠金额' },
      { id: 'p1.8', page: 1, x: 480, y: 459, width: 40, height: h, text: '实付金额', raw: '实付金额' },
      { id: 'p1.9', page: 1, x: 48, y: 420, width: 83, height: h, text: '高级大床房(舒睡', raw: '高级大床房（舒睡' },
      { id: 'p1.10', page: 1, x: 48, y: 404, width: 83, height: h, text: '床品+落地窗+采光', raw: '床品+落地窗+采光' },
      { id: 'p1.11', page: 1, x: 48, y: 388, width: 20, height: h, text: '好)', raw: '好）' },
      { id: 'p1.12', page: 1, x: 181, y: 404, width: 6, height: h, text: '1', raw: '1' },
      { id: 'p1.13', page: 1, x: 276, y: 404, width: 20, height: h, text: '¥472', raw: '¥472' },
      { id: 'p1.14', page: 1, x: 370, y: 404, width: 35, height: h, text: '¥162.08', raw: '¥162.08' },
      { id: 'p1.15', page: 1, x: 482, y: 404, width: 35, height: h, text: paidCell, raw: paidCell },
    ];
    return { mediaType: 'pdf', pageCount: 1, codes: [], observations: obs };
  }

  it('recognises an OTA 消费明细 with labelled 酒店名称, inline 入住日期 range, and table-column 实付金额 (decimal & whole-yuan ¥)', () => {
    const decimal = recognised(otaFolio('¥309.92'));
    expect(decimal).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', missing: [], findings: [] });
    expect(values(decimal)).toEqual({
      hotelName: '测试和平国际酒店(测试店)',
      checkIn: '2026-11-09',
      checkOut: '2026-11-10',
      folioTotal: '309.92',
    });

    const wholeYuan = recognised(otaFolio('¥317', '2026-11-10至 2026-11-11'));
    expect(wholeYuan).toMatchObject({ kind: 'hotel_folio', layout: 'labelled', missing: [], findings: [] });
    expect(values(wholeYuan)).toEqual({
      hotelName: '测试和平国际酒店(测试店)',
      checkIn: '2026-11-10',
      checkOut: '2026-11-11',
      folioTotal: '317.00',
    });
  });

  it('rejects bare unmarked integers in a table column and keeps 消费合计 + 实付金额 distinct when both appear', () => {
    // A bare integer without ¥ or 元 (e.g. a room/order number) is never coerced into folioTotal.
    expect(recognised(otaFolio('317')).missing).toEqual(['folioTotal']);

    // Traditional PMS folio printing both 消费合计 and 实付金额 keeps both fields distinct.
    const both = photo([
      ['入住日期', '2026-11-09'],
      ['离店日期', '2026-11-10'],
      ['消费合计', '472.00'],
      ['实付金额', '309.92'],
    ]);
    expect(values(recognised(both))).toEqual({
      checkIn: '2026-11-09',
      checkOut: '2026-11-10',
      folioTotal: '472.00',
      paidAmount: '309.92',
    });
  });
});
