import type { MaterialKind } from '@baox/contract';
import { cents, daysBetween, isoDate, money } from '../money-date';
import { normalise } from './doc';
import type { ParseOutcome, Recognised } from './dispatch';
import type { Candidate, Finding } from './layout';
import { LLM_PROMPT_VERSION, modelSource, type LlmModality } from './llm-config';
import { SLOTS } from './slots';

// Extensible L2 kind-handler registry and L3 independent deterministic judges (ADR-0044).
// #482 registers `ride_itinerary` (and `hotel_folio` in the next slice); #483 plugs in `dining_receipt`,
// `payment_screenshot`, `taxi_receipt`, and anchored `vat_invoice` repair here with minimal diff.

export const LLM_FALLBACK_LAYOUT = 'llm_fallback';

// Unanchored L2 output attempting to classify an unrecognised document as an invoice or rail ticket is ALWAYS refused
// so non-invoices can never enter ERP invoice import or cause 收票占用 (ADR-0044).
export const FORBIDDEN_UNANCHORED_KINDS: ReadonlySet<string> = new Set(['vat_invoice', 'rail_ticket']);

export type QuotedValue = { value: string; quote: string };

export type JudgeContext = {
  modality: LlmModality;
  modelId: string;
  ocrBacked: boolean;
  // Layout name when L1 already recognised this kind (preserved for metrics/compatibility); null when L1 was unrecognised.
  l1Layout: string | null;
  // Masked clean PDF text when modality === 'text', used for verbatim/city evidence checks; undefined on vision.
  docText?: string;
  // Decoded QR/barcode payloads from ParseDoc (available to #483 anchored vat_invoice repair).
  codes: readonly string[];
};

export type LlmKindHandler = {
  kind: MaterialKind;
  // True when L2 may independently classify an unrecognised document as this kind.
  allowIndependentClassification: boolean;
  // True when L2 may repair a document already anchored by L1/QR as this kind.
  allowAnchoredRepair: (args: { ocrBacked: boolean; l1: ParseOutcome; codes: readonly string[] }) => boolean;
  schemaPrompt: string;
  // Validates raw L2 JSON through deterministic L3 rules; returns null when unusable/empty so caller degrades to L1.
  judge(raw: Record<string, unknown>, context: JudgeContext): Recognised | null;
};

// ---- Shared L3 deterministic helpers (reused across kinds and #483) ----

export function readQuotedField(obj: Record<string, unknown>, key: string): QuotedValue | null {
  const entry = obj[key];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const value = typeof record['value'] === 'string' ? record['value'].trim() : '';
  const quote = typeof record['quote'] === 'string' ? record['quote'].trim() : '';
  // Every adopted field requires both a non-empty value AND a non-empty verbatim source quote (宁缺毋猜).
  if (!value || !quote) return null;
  return { value, quote };
}

const ISO_DATE_STRICT = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/;
const CN_DATE_STRICT = /^(\d{4})年(\d{1,2})月(\d{1,2})日(?:[\s]+(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/;

export function parseStrictCalendarDate(raw: string): string | null {
  const cleaned = normalise(raw);
  const match = ISO_DATE_STRICT.exec(cleaned) ?? CN_DATE_STRICT.exec(cleaned);
  if (!match) return null;
  return isoDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function parsePositiveMoneyCents(raw: string): number | null {
  const cleaned = normalise(raw).replace(/[￥元]/g, (m) => (m === '￥' ? '¥' : ''));
  const value = cents(cleaned);
  return value !== null && value > 0 ? value : null;
}

export function parseNonNegativeMoneyCents(raw: string): number | null {
  const cleaned = normalise(raw).replace(/[￥元]/g, (m) => (m === '￥' ? '¥' : ''));
  const value = cents(cleaned);
  return value !== null && value >= 0 ? value : null;
}

const CLOCK_STRICT = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

export function parseClockTime(raw: string): string | null {
  const cleaned = normalise(raw);
  return CLOCK_STRICT.test(cleaned) ? cleaned : null;
}

// Municipal prefix helper matching `dated-itinerary.ts`: only an explicit `XX市` prefix at the start of both endpoints
// counts as derived city evidence; provinces/autonomous regions and landmarks never count.
const MUNICIPAL_PREFIX = /^([\p{Script=Han}]{2,8}?市)/u;
const NON_CITY_ADMIN = /(省|自治区|自治州|地区)/;
const CITY_NAME_SHAPE = /^[\p{Script=Han}]{2,10}市?$/u;

export function municipalPrefix(address: string | null | undefined): string | null {
  if (!address) return null;
  const hit = MUNICIPAL_PREFIX.exec(normalise(address))?.[1] ?? null;
  return hit && !NON_CITY_ADMIN.test(hit) ? hit : null;
}

export function sameRouteCity(origin: string | null | undefined, destination: string | null | undefined): string | null {
  const from = municipalPrefix(origin);
  return from && from === municipalPrefix(destination) ? from : null;
}

function validatedCity(
  quoted: QuotedValue | null,
  origin: string | null,
  destination: string | null,
  context: JudgeContext,
): { value: string; quote: string; derived: boolean } | null {
  const fromPrefix = municipalPrefix(origin);
  const toPrefix = municipalPrefix(destination);
  // Cross-city explicit municipal prefixes cannot collapse to a single city.
  if (fromPrefix && toPrefix && fromPrefix !== toPrefix) return null;

  if (quoted) {
    const city = normalise(quoted.value);
    if (CITY_NAME_SHAPE.test(city) && !NON_CITY_ADMIN.test(city)) {
      const core = city.replace(/市$/, '');
      const quoteNorm = normalise(quoted.quote);
      const docNorm = context.docText ? normalise(context.docText) : null;
      // Reject landmark-based city guesses: the city name itself must appear verbatim in the quote (and in clean PDF text).
      if (core.length >= 2 && quoteNorm.includes(core) && (docNorm === null || docNorm.includes(core))) {
        return { value: city, quote: quoted.quote, derived: false };
      }
    }
  }

  const derived = sameRouteCity(origin, destination);
  if (derived) {
    return { value: derived, quote: `${origin ?? ''} → ${destination ?? ''}`, derived: true };
  }
  return null;
}

export function buildL2Recognised(args: {
  kind: MaterialKind;
  kindLabel: string;
  candidates: Candidate[];
  findings: Finding[];
  context: JudgeContext;
}): Recognised {
  const filled = new Set(args.candidates.filter((c) => c.value !== '').map((c) => c.key));
  return {
    outcome: 'recognised',
    kind: args.kind,
    layout: args.context.l1Layout ?? LLM_FALLBACK_LAYOUT,
    parserVersion: LLM_PROMPT_VERSION,
    kindLabel: args.kindLabel,
    candidates: args.candidates,
    findings: args.findings,
    missing: SLOTS[args.kind].filter((slot) => slot.required && !filled.has(slot.key)).map((slot) => slot.key),
    tier: 'l2',
    ...(args.context.ocrBacked ? { ocrBacked: true } : {}),
  };
}

export function modelCandidate(
  key: string,
  value: string,
  quote: string,
  context: JudgeContext,
  evidence: Candidate['evidence'] = 'explicit',
): Candidate {
  return {
    key,
    value,
    source: modelSource(context.modality, context.modelId),
    parserVersion: LLM_PROMPT_VERSION,
    evidence,
    refs: [{ page: 1, observationIds: [], text: quote }],
  };
}

// ---- ride_itinerary handler ----

const RIDE_ITINERARY_SCHEMA_PROMPT = `当材料是网约车行程单（ride_itinerary）时，返回 JSON：
{
  "kind": "ride_itinerary",
  "carrierLabel": { "value": "平台或承运方简称", "quote": "原文" } | null,
  "applyDate": { "value": "YYYY-MM-DD", "quote": "原文" } | null,
  "segmentCount": { "value": "整数字符串", "quote": "原文" } | null,
  "itineraryTotal": { "value": "两位小数如 68.50", "quote": "原文" } | null,
  "segments": [
    {
      "index": 1,
      "date": { "value": "YYYY-MM-DD", "quote": "原文" } | null,
      "time": { "value": "HH:MM 或 HH:MM:SS", "quote": "原文" } | null,
      "carrier": { "value": "服务方", "quote": "原文" } | null,
      "carType": { "value": "车型", "quote": "原文" } | null,
      "city": { "value": "仅当票面印有城市列或显式市级前缀时填写，禁止凭地标/机场/火车站猜测", "quote": "原文" } | null,
      "origin": { "value": "起点", "quote": "原文" } | null,
      "destination": { "value": "终点", "quote": "原文" } | null,
      "amount": { "value": "两位小数如 38.50", "quote": "原文" } | null
    }
  ]
}`;

const rideItineraryHandler: LlmKindHandler = {
  kind: 'ride_itinerary',
  allowIndependentClassification: true,
  allowAnchoredRepair: () => true,
  schemaPrompt: RIDE_ITINERARY_SCHEMA_PROMPT,

  judge(raw, context) {
    const candidates: Candidate[] = [];
    const findings: Finding[] = [];
    const add = (key: string, value: string, quote: string, evidence: Candidate['evidence'] = 'explicit') => {
      candidates.push(modelCandidate(key, value, quote, context, evidence));
    };

    const carrierLabel = readQuotedField(raw, 'carrierLabel');
    const cleanBrand = carrierLabel?.value.replace(/行程(?:报销)?单$/, '').trim() ?? '';
    const kindLabel = cleanBrand && cleanBrand.length <= 16 ? `${cleanBrand}行程单` : '网约车行程单';

    const applyQuoted = readQuotedField(raw, 'applyDate');
    const applyDate = applyQuoted ? parseStrictCalendarDate(applyQuoted.value) : null;
    if (applyQuoted && applyDate) add('applyDate', applyDate, applyQuoted.quote);

    const countQuoted = readQuotedField(raw, 'segmentCount');
    const declaredCount = countQuoted && /^\d+$/.test(countQuoted.value) && Number(countQuoted.value) > 0 ? Number(countQuoted.value) : null;
    if (countQuoted && declaredCount !== null) add('segmentCount', String(declaredCount), countQuoted.quote);

    const totalQuoted = readQuotedField(raw, 'itineraryTotal');
    const declaredTotal = totalQuoted ? parsePositiveMoneyCents(totalQuoted.value) : null;
    if (totalQuoted && declaredTotal !== null) add('itineraryTotal', money(declaredTotal), totalQuoted.quote);

    const rawSegments = Array.isArray(raw['segments']) ? raw['segments'] : [];
    const parsedLegs = rawSegments.map((entry, idx) => {
      const seg = entry && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Record<string, unknown>) : {};
      const index = typeof seg['index'] === 'number' && Number.isInteger(seg['index']) ? seg['index'] : idx + 1;
      const dateQuoted = readQuotedField(seg, 'date');
      const date = dateQuoted ? parseStrictCalendarDate(dateQuoted.value) : null;
      const timeQuoted = readQuotedField(seg, 'time');
      const time = timeQuoted ? parseClockTime(timeQuoted.value) : null;
      const carrier = readQuotedField(seg, 'carrier');
      const carType = readQuotedField(seg, 'carType');
      const origin = readQuotedField(seg, 'origin');
      const destination = readQuotedField(seg, 'destination');
      const city = validatedCity(readQuotedField(seg, 'city'), origin?.value ?? null, destination?.value ?? null, context);
      const amountQuoted = readQuotedField(seg, 'amount');
      const amount = amountQuoted ? parsePositiveMoneyCents(amountQuoted.value) : null;
      return { index, dateQuoted, date, timeQuoted, time, carrier, carType, origin, destination, city, amountQuoted, amount };
    });

    // If L2 returned zero readable facts at all (completely blank/unreadable), degrade to L1.
    if (candidates.length === 0 && parsedLegs.length === 0) return null;

    // L3 deterministic checks — identical all-or-nothing leg gate to `dated-itinerary.ts`.
    const refuse = (code: string, message: string) => findings.push({ kind: 'validation', code, message });
    if (declaredCount === null || declaredCount <= 0 || parsedLegs.length !== declaredCount) {
      refuse('segment_rows_incomplete', `逐段明细读到 ${parsedLegs.length} 行，行程单声明${declaredCount !== null ? ` ${declaredCount} 笔` : '的笔数没读到'}；整块不采用。`);
    }
    parsedLegs.forEach((leg, i) => {
      const no = i + 1;
      if (leg.index !== no) refuse(`segment_index_unexpected.${no}`, `第 ${no} 段的序号读成了 ${leg.index}；整块不采用。`);
      if (!leg.date) refuse(`segment_field_unreadable.${no}.date`, `第 ${no} 段的用车日期没读到有效值；整块不采用。`);
      if (leg.amount === null) refuse(`segment_field_unreadable.${no}.amount`, `第 ${no} 段的金额没读到；整块不采用。`);
      if (!leg.origin || !leg.destination) refuse(`route_incomplete.${no}`, `第 ${no} 段的起点或终点没有完整读到，不能用半截路线。`);
    });
    if (declaredTotal !== null && parsedLegs.length > 0 && parsedLegs.every((leg) => leg.amount !== null)) {
      const sum = parsedLegs.reduce((acc, leg) => acc + (leg.amount ?? 0), 0);
      if (sum !== declaredTotal) {
        refuse('segment_total_mismatch', `逐段金额合计 ${money(sum)}，行程单合计 ${money(declaredTotal)}，对不上；整块不采用。`);
      }
    }

    if (findings.length === 0) {
      parsedLegs.forEach((leg, i) => {
        const at = (field: string) => `segments[${i}].${field}`;
        if (leg.date && leg.dateQuoted) add(at('date'), leg.date, leg.dateQuoted.quote);
        if (leg.time && leg.timeQuoted) add(at('time'), leg.time, leg.timeQuoted.quote);
        if (leg.carrier) add(at('carrier'), leg.carrier.value, leg.carrier.quote);
        if (leg.carType) add(at('carType'), leg.carType.value, leg.carType.quote);
        if (leg.city) add(at('city'), leg.city.value, leg.city.quote, leg.city.derived ? 'derived' : 'explicit');
        if (leg.origin) add(at('origin'), leg.origin.value, leg.origin.quote);
        if (leg.destination) add(at('destination'), leg.destination.value, leg.destination.quote);
        if (leg.amount !== null && leg.amountQuoted) add(at('amount'), money(leg.amount), leg.amountQuoted.quote);
      });
    }

    return buildL2Recognised({ kind: 'ride_itinerary', kindLabel, candidates, findings, context });
  },
};

// ---- hotel_folio handler ----

const HOTEL_FOLIO_SCHEMA_PROMPT = `当材料是酒店结账单/水单（hotel_folio）时，返回 JSON：
{
  "kind": "hotel_folio",
  "hotelName": { "value": "酒店名称", "quote": "原文" } | null,
  "guestName": { "value": "入住人", "quote": "原文" } | null,
  "roomNumber": { "value": "房号", "quote": "原文" } | null,
  "checkIn": { "value": "YYYY-MM-DD", "quote": "原文" } | null,
  "checkOut": { "value": "YYYY-MM-DD", "quote": "原文" } | null,
  "nights": { "value": "整数字符串", "quote": "原文" } | null,
  "roomRate": { "value": "两位小数如 380.00", "quote": "原文" } | null,
  "folioTotal": { "value": "两位小数如 1140.00", "quote": "原文" } | null,
  "paidAmount": { "value": "两位小数如 1140.00", "quote": "原文" } | null
}
注意：绝对不要根据入住日期与天数推算离店日期，也不要反算金额；看不清的日期或金额必须填 null。`;

const hotelFolioHandler: LlmKindHandler = {
  kind: 'hotel_folio',
  allowIndependentClassification: true,
  allowAnchoredRepair: () => true,
  schemaPrompt: HOTEL_FOLIO_SCHEMA_PROMPT,

  judge(raw, context) {
    const candidates: Candidate[] = [];
    const findings: Finding[] = [];
    const add = (key: string, value: string, quote: string) => {
      candidates.push(modelCandidate(key, value, quote, context));
    };

    for (const key of ['hotelName', 'guestName', 'roomNumber'] as const) {
      const quoted = readQuotedField(raw, key);
      if (quoted) add(key, quoted.value, quoted.quote);
    }

    const checkInQuoted = readQuotedField(raw, 'checkIn');
    const checkIn = checkInQuoted ? parseStrictCalendarDate(checkInQuoted.value) : null;
    if (checkInQuoted && checkIn) add('checkIn', checkIn, checkInQuoted.quote);

    const checkOutQuoted = readQuotedField(raw, 'checkOut');
    const checkOut = checkOutQuoted ? parseStrictCalendarDate(checkOutQuoted.value) : null;
    if (checkOutQuoted && checkOut) add('checkOut', checkOut, checkOutQuoted.quote);

    const nightsQuoted = readQuotedField(raw, 'nights');
    const nights = nightsQuoted && /^\d+$/.test(nightsQuoted.value) ? Number(nightsQuoted.value) : null;
    if (nightsQuoted && nights !== null) add('nights', String(nights), nightsQuoted.quote);

    const rateQuoted = readQuotedField(raw, 'roomRate');
    const rate = rateQuoted ? parsePositiveMoneyCents(rateQuoted.value) : null;
    if (rateQuoted && rate !== null) add('roomRate', money(rate), rateQuoted.quote);

    const totalQuoted = readQuotedField(raw, 'folioTotal');
    const total = totalQuoted ? parsePositiveMoneyCents(totalQuoted.value) : null;
    if (totalQuoted && total !== null) add('folioTotal', money(total), totalQuoted.quote);

    const paidQuoted = readQuotedField(raw, 'paidAmount');
    const paid = paidQuoted ? parseNonNegativeMoneyCents(paidQuoted.value) : null;
    if (paidQuoted && paid !== null) add('paidAmount', money(paid), paidQuoted.quote);

    if (candidates.length === 0) return null;

    if (checkIn && checkOut && checkIn === checkOut) {
      findings.push({ kind: 'advisory', code: 'same_day_stay', message: `入住与离店同日（${checkIn}），可能为凌晨入住，请核对原件。` });
    }
    if (checkIn && checkOut && checkOut < checkIn) {
      findings.push({ kind: 'validation', code: 'dates_reversed', message: `离店日期 ${checkOut} 早于入住日期 ${checkIn}，日期颠倒。` });
    }
    if (checkIn && checkOut && nights !== null && daysBetween(checkIn, checkOut) !== nights) {
      findings.push({
        kind: 'validation',
        code: 'nights_mismatch',
        message: `入住 ${checkIn} 到离店 ${checkOut} 是 ${daysBetween(checkIn, checkOut)} 晚，结账单写的是 ${nights} 晚。`,
      });
    }

    return buildL2Recognised({ kind: 'hotel_folio', kindLabel: '酒店结账单', candidates, findings, context });
  },
};

// Registry of L2 kind handlers. #482 registers ride_itinerary and hotel_folio; #483 adds receipts and anchored vat_invoice.
export const LLM_KIND_HANDLERS: Partial<Readonly<Record<MaterialKind, LlmKindHandler>>> = {
  ride_itinerary: rideItineraryHandler,
  hotel_folio: hotelFolioHandler,
};

export function independentClassificationHandlers(): LlmKindHandler[] {
  return Object.values(LLM_KIND_HANDLERS).filter((h): h is LlmKindHandler => Boolean(h?.allowIndependentClassification));
}

export function handlerForKind(kind: string): LlmKindHandler | null {
  return (LLM_KIND_HANDLERS as Record<string, LlmKindHandler | undefined>)[kind] ?? null;
}
