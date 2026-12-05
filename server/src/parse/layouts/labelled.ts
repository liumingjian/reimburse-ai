import { cents, money } from '../../money-date';
import { compact, rows, type ParseDoc, type TextObservation } from '../doc';
import { ruleSource, type Candidate, type EvidenceRef, type Finding, type Layout } from '../layout';
import { hotelFolioStayFindings } from '../validators';

// `hotel_folio/labelled`: a hotel 结账单 or 水单 (folio) of any hotel, read through its field labels, from a PDF text
// layer or a photo. A folio is reference material: it proves the stay dates of a hotel invoice and is never an
// invoice itself (kernel `parse.mjs` hotel_folio rules).
//
// Recognition does not look at the chain name (#211) or the title: on a photo the name is never one contiguous text
// observation, many a 水单 prints no 结账单 title at all, and neither is what a folio proves. On a PDF a label
// and its value usually arrive as one text run, sometimes several fields to a run (`入住日期:…,房号:…`); on a photo
// they are separate boxes, so each value is read by position from its label (as `taxi_receipt/machine_printed` does).
// A value that cannot be read stays missing: no amount is back-calculated (ADR-0017), and no date or 天数 (nights) is
// derived from the others (#212).

const KIND = 'hotel_folio';
const NAME = 'labelled';
const VERSION = '5';
const SOURCE = ruleSource(KIND, NAME);
const LABEL = '酒店结账单';

// Each field under the labels hotels print for it, on NFKC text without whitespace; the first that a document carries
// is the one read. Hard anchors: the three fields a folio exists to prove — check-in, check-out and the total — each
// under one of its labels. A restaurant's 结账单 prints a total but no stay dates, so it never recognises.
const LABELS = {
  checkIn: [
    '入住日期', '到店日期', '抵店日期', '进店日期',
    '入住时间', '到店时间', '抵店时间', '进店时间',
    'Check-in', 'CheckIn', 'Check-inDate', 'CheckInDate', 'Check-inTime', 'CheckInTime',
    'ArrivalDate', 'ArrivalTime', 'Arrival',
  ],
  checkOut: [
    '离店日期', '退房日期',
    '离店时间', '退房时间',
    'Check-out', 'CheckOut', 'Check-outDate', 'CheckOutDate', 'Check-outTime', 'CheckOutTime',
    'DepartureDate', 'DepartureTime', 'Departure',
  ],
  stayRange: [
    '入离日期', '住离日期', '抵离日期',
    '入住/离店日期', '入住离店日期', '入住-离店日期',
    '入离时间', '住离时间', '抵离时间',
    '入住/离店时间', '入住离店时间',
    '入住周期', '住宿日期', '住宿期间',
    'StayDates', 'StayDate', 'Check-in/Check-out', 'Check-in/out',
  ],
  roomNumber: ['房号', '房间号', '房间编号', '客房号', 'RoomNo.', 'RoomNo', 'RoomNumber', 'Room'],
  folioTotal: [
    '消费合计', '收费', '费用合计', '账单合计', '消费总额', '应收合计', '实付合计',
    '实付金额', '应付金额',
    '合计金额', '应付合计', '消费总计', '总消费', '账单总额', '费用总额', '总计',
    'Total', 'TotalAmount', 'TotalCharges', 'GrandTotal',
  ],
  hotelName: ['酒店名称', '入住酒店', 'HotelName'],
  guestName: ['入住人', '姓名', '宾客姓名', '客人姓名', '住客姓名', '旅客姓名', '宾客', '客人', 'GuestName', 'Guest'],
  nights: ['天数', '晚数', '入住天数', '入住晚数', '房晚', '房晚数', '住宿天数', 'Nights', 'Night'],
  roomRate: ['房价', '房费单价', '每日房价', '日房价', 'RoomRate', 'Rate'],
  paidAmount: [
    '已付款(预授权结算)', '已付金额', '已付款', '付款合计', '实付金额', '实收金额',
    '已收金额', '已结金额', '实付合计', 'PaidAmount', 'AmountPaid', 'Paid',
  ],
} as const satisfies Record<string, readonly string[]>;
type Field = keyof typeof LABELS;
const ANCHORS: readonly Field[] = ['checkIn', 'checkOut', 'folioTotal'];

// Hotel-specific stay/room labels exported so `dining_receipt/labelled` stays strictly disjoint from `hotel_folio/labelled`.
export const HOTEL_ANCHOR_LABELS: readonly string[] = [...LABELS.checkIn, ...LABELS.checkOut, ...LABELS.stayRange, ...LABELS.roomNumber];

// Where a value may sit relative to its label, as multiples of the label's own text height (a photo's pixel scale
// depends on the camera, a PDF's on the font): right of the label with its vertical centre within this band, else the
// box directly below the label with at most this gap. On a photo, mild line misalignment widens the band up to
// `PHOTO_ROW_BAND`, capped strictly inside the half-pitch (`NEIGHBOUR_SPLIT`) to any neighbouring label in the same
// column so a label never steals a neighbouring row's value.
const ROW_BAND = 0.5;
const PHOTO_ROW_BAND = 0.85;
const PHOTO_X_OVERLAP = 0.25;
const NEIGHBOUR_SPLIT = 0.45;
const BELOW_GAP = 1;
// How far below a bare table column header (e.g. `房型名称 | 数量 | 原价 | 优惠金额 | 实付金额`) its first row's
// amount cell may sit when a neighbouring description column wraps across lines and vertically centres the row.
const TABLE_COLUMN_GAP = 6;

// Optional trailing timestamps (`HH:MM` or `HH:MM:SS`, with optional `T` after whitespace compaction). Fixed-width date
// shapes unambiguously allow a 1- or 2-digit hour; variable-width slash/dot dates require a 2-digit hour so day and
// hour digits can never split ambiguously.
const TIME_2 = '(?:T?(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?)?';
const TIME_12 = '(?:T?(?:[01]?\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?)?';

// The date shapes a folio value may take. Each is fully anchored; a value matching none leaves the date missing — no
// looser pattern is tried after these, and the matched digits must still be a calendar date.
const DATE_SHAPES: readonly RegExp[] = [
  // ISO, as the PDF text layer prints it: 2026-08-09, optionally with HH:MM(:SS).
  new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})${TIME_12}$`),
  // Slashed: 2026/08/09 or 2026/8/9.
  new RegExp(`^(\\d{4})\\/(\\d{1,2})\\/(\\d{1,2})${TIME_2}$`),
  // Dotted: 2026.08.09 or 2026.8.9.
  new RegExp(`^(\\d{4})\\.(\\d{1,2})\\.(\\d{1,2})${TIME_2}$`),
  // Chinese: 2026年08月09日 or 2026年8月9日.
  new RegExp(`^(\\d{4})年(\\d{1,2})月(\\d{1,2})日${TIME_12}$`),
  // Compact digits: 20260809. Also how OCR returns an ISO date whose hyphens it did not see.
  new RegExp(`^(\\d{4})(\\d{2})(\\d{2})${TIME_12}$`),
  // An ISO date with the second hyphen unseen by OCR: 2026-0809.
  new RegExp(`^(\\d{4})-(\\d{2})(\\d{2})${TIME_12}$`),
  // An ISO date with the first hyphen unseen by OCR: 202608-09.
  new RegExp(`^(\\d{4})(\\d{2})-(\\d{2})${TIME_12}$`),
  // Hyphen then dot, with or without 日: 2026-9.16, 2026-9.16日.
  new RegExp(`^(\\d{4})-(\\d{1,2})\\.(\\d{1,2})日?${TIME_2}$`),
];

// A hotel's name as a folio heads it: ending in a generic lodging word, optionally with its branch in parentheses.
// Not a chain list; it is only read above the 入住日期 label, where the folio header is.
const HOTEL_NAME = /^[^:]{2,}(?:酒店|宾馆|饭店|旅馆|客栈)(?:\(.+\))?$/;
const NIGHTS = /^(\d+)(?:晚|天|间夜)?$/;
const RATE = /^([\d,]+\.\d{2})/;
const CHARGE_DATE = /^\d{4}-\d{2}-\d{2}$/;
// A room number printed with words after it (`1426入住2天`) is its leading number; one that starts with words (`A栋1208`)
// is kept whole.
const ROOM = /^[A-Za-z]?\d[\dA-Za-z-]*/;

const ref = (observations: readonly TextObservation[]): EvidenceRef[] =>
  observations.length ? [{ page: observations[0]?.page ?? 1, observationIds: observations.map((o) => o.id), text: observations.map((o) => o.raw).join(' ') }] : [];

const centre = (o: TextObservation) => o.y + o.height / 2;
const allLabels: readonly string[] = Object.values(LABELS).flat();
const allLabelsLower: readonly string[] = [...new Set(allLabels.map((label) => label.toLowerCase()))];

function startsWithLabel(lower: string, at: number, labelLower: string): boolean {
  if (!lower.startsWith(labelLower, at)) return false;
  const next = lower[at + labelLower.length];
  return next === undefined || /[:：,;，；]/.test(next);
}

// A run's `label:value` fields. It splits at a comma or semicolon that a label follows, so `入住日期:…,房号:1426` is two
// fields and `消费合计:3,640.00` stays one.
function fields(text: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (/[,;，；]/.test(text[i] ?? '') && allLabelsLower.some((label) => startsWithLabel(lower, i + 1, label))) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return [...out, text.slice(start)];
}

// What a run carries under `label`: '' for the label alone, the value for the label, its colon and a value in one
// field; null when the run does not carry it. A longer word that only starts with the label (`房号类型`) is not that
// label.
function carried(text: string, label: string): string | null {
  const labelLower = label.toLowerCase();
  for (const field of fields(compact(text))) {
    const fieldLower = field.toLowerCase();
    if (fieldLower === labelLower) return '';
    if (fieldLower.startsWith(labelLower) && /^[:：]/.test(field.slice(label.length))) return field.slice(label.length + 1);
  }
  return null;
}
const carries = (o: TextObservation, label: string) => carried(o.text, label) !== null;
const labelOf = (doc: ParseDoc, field: Field): { box: TextObservation; label: string } | undefined => {
  for (const label of LABELS[field]) {
    const box = doc.observations.find((o) => carries(o, label));
    if (box) return { box, label };
  }
  return undefined;
};

type Read = { text: string; raw: string; observations: TextObservation[] };

// A value in a run of its own, without the one colon some text layers print with it rather than with the label
// (华住's `入住日期` then `： 2026-07-03`, #447). Only one: a second colon is not a value shape any field reads.
const uncolon = (text: string) => compact(text).replace(/^[:：]/, '');

// A field's value: in the label's own run when OCR or the text layer kept them together; else the nearest box right of
// the label within its row band; else the box directly below it within the gap, less a leading colon. A box that is
// itself a label is never a value.
function valueOf(doc: ParseDoc, field: Field): Read | null {
  const found = labelOf(doc, field);
  if (!found) return null;
  const { box, label } = found;
  const rest = carried(box.text, label);
  if (rest) return { text: rest, raw: carried(box.raw, label) || rest, observations: [box] };
  const pageObs = doc.observations.filter((o) => o !== box && o.page === box.page);
  const isLabel = (o: TextObservation) => allLabels.some((l) => carries(o, l));
  const otherLabels = pageObs.filter(isLabel);
  const others = pageObs.filter((o) => !isLabel(o));
  const bandFactor = doc.mediaType === 'image' ? PHOTO_ROW_BAND : ROW_BAND;
  const maxBand = box.height * bandFactor;
  const xOverlap = doc.mediaType === 'image' ? box.height * PHOTO_X_OVERLAP : 0;

  const sameColumn = otherLabels.filter((l) => l.x < box.x + box.width && l.x + l.width > box.x);
  const aboveLabel = sameColumn.filter((l) => centre(l) > centre(box)).sort((a, b) => centre(a) - centre(b))[0];
  const belowLabel = sameColumn.filter((l) => centre(l) < centre(box)).sort((a, b) => centre(b) - centre(a))[0];
  const upperLimit = aboveLabel ? Math.min(maxBand, (centre(aboveLabel) - centre(box)) * NEIGHBOUR_SPLIT) : maxBand;
  const lowerLimit = belowLabel ? Math.min(maxBand, (centre(box) - centre(belowLabel)) * NEIGHBOUR_SPLIT) : maxBand;

  const hasLabelBetween = (o: TextObservation) =>
    otherLabels.some((l) =>
      l.x >= box.x + box.width - xOverlap
      && l.x < o.x
      && Math.abs(centre(l) - centre(o)) <= Math.max(l.height, box.height) * bandFactor,
    );

  const right = others
    .filter((o) => {
      const dy = centre(o) - centre(box);
      return o.x >= box.x + box.width - xOverlap
        && o.x + o.width > box.x + box.width
        && dy <= upperLimit
        && -dy <= lowerLimit
        && !hasLabelBetween(o);
    })
    .sort((a, b) => a.x - b.x || Math.abs(centre(a) - centre(box)) - Math.abs(centre(b) - centre(box)))[0];
  const below = others
    .filter((o) => {
      const gap = box.y - (o.y + o.height);
      if (gap < -box.height * ROW_BAND || gap > box.height * BELOW_GAP || o.y >= box.y || o.x >= box.x + box.width || o.x + o.width <= box.x) return false;
      if (belowLabel && centre(belowLabel) > centre(o)) return false;
      return !otherLabels.some((l) => l.x + l.width <= o.x + xOverlap && Math.abs(centre(l) - centre(o)) <= Math.max(l.height, o.height) * bandFactor);
    })
    .sort((a, b) => b.y - a.y)[0];
  const value = right ?? below;
  if (!value) return null;
  const text = uncolon(value.text);
  return text ? { text, raw: uncolon(value.raw), observations: [box, value] } : null;
}

// Folio money: standard two-decimal amounts (`3,640.00`, `¥309.92`, `309.92元`), plus whole-yuan or one-decimal
// amounts when explicitly currency-marked (`¥317`, `317元`, `¥317.5`) so bare integers like room or order numbers are
// never mistaken for totals.
const CURRENCY_SHORTHAND = /^(?:[¥￥](-)?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d))?|(-)?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d))?元)$/;
function folioMoney(text: string): number | null {
  const cleaned = text.replace(/\s+/g, '');
  const exact = cents(cleaned.replace(/元$/, ''));
  if (exact !== null) return exact;
  const short = CURRENCY_SHORTHAND.exec(cleaned);
  if (!short) return null;
  const negative = Boolean(short[1] ?? short[4]);
  const whole = Number((short[2] ?? short[5] ?? '').replace(/,/g, ''));
  const tenths = Number(short[3] ?? short[6] ?? '0');
  const value = whole * 100 + tenths * 10;
  return negative ? -value : value;
}

// Reads the money cell directly under a bare table column header (such as `实付金额` in an OTA 消费明细 table whose
// wrapped room name vertically centres the numeric cells past `BELOW_GAP`). Requires a bare label (no inline value or
// colon) sharing its horizontal row with at least two sibling column headers so form labels never steal unrelated
// numbers lower on the page.
function columnMoneyBelow(doc: ParseDoc, field: 'folioTotal' | 'paidAmount'): Read | null {
  const found = labelOf(doc, field);
  if (!found) return null;
  const { box, label } = found;
  if (carried(box.text, label) !== '' || /[:：]$/.test(compact(box.text))) return null;
  const pageObs = doc.observations.filter((o) => o !== box && o.page === box.page);
  const siblingsOnRow = pageObs.filter((o) => Math.abs(centre(o) - centre(box)) <= Math.max(box.height, o.height) * ROW_BAND);
  if (siblingsOnRow.length < 2) return null;

  const isLabel = (o: TextObservation) => allLabels.some((l) => carries(o, l));
  const otherLabels = pageObs.filter(isLabel);
  const belowLabel = otherLabels
    .filter((l) => l.x < box.x + box.width && l.x + l.width > box.x && centre(l) < centre(box))
    .sort((a, b) => centre(b) - centre(a))[0];

  const candidate = pageObs
    .filter((o) => {
      if (isLabel(o)) return false;
      const gap = box.y - (o.y + o.height);
      if (gap < -box.height * ROW_BAND || gap > box.height * TABLE_COLUMN_GAP || o.y >= box.y) return false;
      if (o.x >= box.x + box.width || o.x + o.width <= box.x) return false;
      if (belowLabel && centre(belowLabel) > centre(o)) return false;
      return !otherLabels.some((l) => l.x + l.width <= o.x && Math.abs(centre(l) - centre(o)) <= Math.max(l.height, o.height) * ROW_BAND);
    })
    .sort((a, b) => b.y - a.y)[0];
  if (!candidate) return null;
  const text = uncolon(candidate.text);
  return text && folioMoney(text) !== null ? { text, raw: uncolon(candidate.raw), observations: [box, candidate] } : null;
}

function validDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// A value in one of `DATE_SHAPES` that is a calendar date, as `YYYY-MM-DD`; null otherwise.
function dateOf(text: string): string | null {
  for (const shape of DATE_SHAPES) {
    const match = shape.exec(text);
    if (!match) continue;
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    return validDate(year, month, day) ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` : null;
  }
  return null;
}

const RANGE_SEP = /至|到|~|～|—|–|-|\/|to/gi;
const CLEAR_RANGE_SEP = /至|到|~|～|—|–|to/gi;

// A single-field stay range (`2026-08-09 至 2026-08-22`, `2026-08-09-2026-08-22`, etc.). Splits only when a unique
// separator yields two valid dates, or when a single unambiguous range word splits one valid date from an unreadable
// side so the invalid side stays missing.
function dateRangeOf(text: string): { checkIn: string | null; checkOut: string | null } {
  const pairs: { checkIn: string; checkOut: string }[] = [];
  for (const match of text.matchAll(RANGE_SEP)) {
    const left = text.slice(0, match.index);
    const right = text.slice(match.index + match[0].length);
    const checkIn = dateOf(left);
    const checkOut = dateOf(right);
    if (checkIn && checkOut) pairs.push({ checkIn, checkOut });
  }
  if (pairs.length === 1 && pairs[0]) return pairs[0];
  if (pairs.length > 1) return { checkIn: null, checkOut: null };
  const clear = [...text.matchAll(CLEAR_RANGE_SEP)];
  if (clear.length === 1 && clear[0]) {
    const left = text.slice(0, clear[0].index);
    const right = text.slice(clear[0].index + clear[0][0].length);
    return { checkIn: dateOf(left), checkOut: dateOf(right) };
  }
  return { checkIn: null, checkOut: null };
}

function inlineCheckInRange(doc: ParseDoc): { read: Read; checkIn: string; checkOut: string } | null {
  const read = valueOf(doc, 'checkIn');
  if (!read) return null;
  const range = dateRangeOf(read.text);
  return range.checkIn && range.checkOut ? { read, checkIn: range.checkIn, checkOut: range.checkOut } : null;
}

// The charge rows: each row between the 日期/项目/金额 header and 消费合计 that starts with a date, its amount right-most.
// PDF only: per-night charge rows are not read from a photo (#211 non-goal). Null when the table is not there.
function charges(doc: ParseDoc): number[] | null {
  if (doc.mediaType !== 'pdf') return null;
  const all = rows(doc);
  const headerAt = all.findIndex((row) => row.some((o) => compact(o.text) === '项目') && row.some((o) => compact(o.text) === '金额'));
  if (headerAt < 0) return null;
  const out: number[] = [];
  for (const row of all.slice(headerAt + 1)) {
    if (row.some((o) => LABELS.folioTotal.some((label) => carries(o, label)))) break;
    const amount = cents(row.at(-1)?.text ?? '');
    if (CHARGE_DATE.test(compact(row[0]?.text ?? '')) && amount !== null) out.push(amount);
  }
  return out;
}

export const labelled: Layout = {
  kind: KIND,
  name: NAME,
  version: VERSION,
  label: LABEL,

  recognise(doc) {
    if (labelOf(doc, 'folioTotal') === undefined) return false;
    return ANCHORS.every((field) => labelOf(doc, field) !== undefined)
      || labelOf(doc, 'stayRange') !== undefined
      || inlineCheckInRange(doc) !== null;
  },

  parse(doc) {
    const candidates: Candidate[] = [];
    const findings: Finding[] = [];
    const add = (key: string, value: string | null | undefined, observations: TextObservation[]) => {
      if (value) candidates.push({ key, value, source: SOURCE, parserVersion: VERSION, evidence: 'explicit', refs: ref(observations) });
      return value ?? null;
    };
    const read = (key: Field) => valueOf(doc, key);
    const amount = (key: 'folioTotal' | 'paidAmount') => {
      const value = read(key) ?? columnMoneyBelow(doc, key);
      const parsed = value ? folioMoney(value.text) : null;
      if (value && parsed !== null) add(key, money(parsed), value.observations);
      return parsed;
    };

    const labelledHotel = read('hotelName');
    const stayLabel = labelOf(doc, 'checkIn')?.box ?? labelOf(doc, 'stayRange')?.box;
    const hotel = !labelledHotel
      ? doc.observations.find((o) => HOTEL_NAME.test(compact(o.text)) && stayLabel && o.page === stayLabel.page && o.y > stayLabel.y)
      : undefined;
    if (labelledHotel) add('hotelName', labelledHotel.raw, labelledHotel.observations);
    else if (hotel) add('hotelName', compact(hotel.raw), [hotel]);
    const guest = read('guestName');
    if (guest) add('guestName', guest.raw, guest.observations);
    const room = read('roomNumber');
    if (room) add('roomNumber', ROOM.exec(room.raw)?.[0] ?? room.raw, room.observations);
    const dates: Record<'checkIn' | 'checkOut', string | null> = { checkIn: null, checkOut: null };
    for (const key of ['checkIn', 'checkOut'] as const) {
      const value = read(key);
      if (value) dates[key] = add(key, dateOf(value.text), value.observations);
    }
    if (!dates.checkIn || !dates.checkOut) {
      const rangeRead = read('stayRange') ?? (!dates.checkIn && !dates.checkOut ? inlineCheckInRange(doc)?.read ?? null : null);
      if (rangeRead) {
        const range = dateRangeOf(rangeRead.text);
        if (!dates.checkIn && range.checkIn) dates.checkIn = add('checkIn', range.checkIn, rangeRead.observations);
        if (!dates.checkOut && range.checkOut) dates.checkOut = add('checkOut', range.checkOut, rangeRead.observations);
      }
    }
    const nightsValue = read('nights');
    const nightsText = nightsValue ? add('nights', NIGHTS.exec(nightsValue.text)?.[1], nightsValue.observations) : null;
    const rateValue = read('roomRate');
    const rate = rateValue ? cents(RATE.exec(rateValue.text)?.[1] ?? '') : null;
    if (rateValue && rate !== null) add('roomRate', money(rate), rateValue.observations);
    const totalFound = labelOf(doc, 'folioTotal');
    const total = amount('folioTotal');
    const paidFound = labelOf(doc, 'paidAmount');
    if (paidFound && (paidFound.box !== totalFound?.box || paidFound.label !== totalFound?.label)) amount('paidAmount');

    // Deterministic checks: the dates are in order; the dates span the printed nights; the charge rows add up to
    // 消费合计, to the cent. A check-in after midnight prints the same day for 入住 and 离店 (#448): the printed dates
    // stand, nothing is shifted, and the employee is asked to check the original. 离店 before 入住 is blocking.
    const { checkIn, checkOut } = dates;
    findings.push(
      ...hotelFolioStayFindings({
        ...(checkIn ? { checkIn } : {}),
        ...(checkOut ? { checkOut } : {}),
        ...(nightsText ? { nights: nightsText } : {}),
      }),
    );
    const rowAmounts = charges(doc);
    const rowsTotal = rowAmounts?.reduce((acc, value) => acc + value, 0) ?? null;
    if (total !== null && rowsTotal !== null && rowsTotal !== total) {
      findings.push({ kind: 'validation', code: 'charges_not_conserved', message: `消费明细加起来是 ${money(rowsTotal)}，和消费合计 ${money(total)} 对不上。` });
    }

    return { kindLabel: LABEL, candidates, findings };
  },
};
