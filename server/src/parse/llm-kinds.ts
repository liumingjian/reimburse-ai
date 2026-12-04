import type { MaterialKind } from '@baox/contract';
import { KINDS } from '../kind-policy';
import { cents, daysBetween, isoDate, money } from '../money-date';
import { normalise } from './doc';
import type { ParseOutcome, Recognised } from './dispatch';
import type { Candidate, Finding } from './layout';
import { einvoice, QR_SOURCE, readQr } from './layouts/einvoice';
import { cityOfInvoiceCode } from './layouts/taxi';
import { LLM_PROMPT_VERSION, modelSource, type LlmModality } from './llm-config';
import { SLOTS, vatItemCategory } from './slots';

// Extensible L2 kind-handler registry and L3 independent deterministic judges (ADR-0044).
// Registers independent handlers (`ride_itinerary`, `hotel_folio`, `dining_receipt`, OCR-only `payment_screenshot` and
// `taxi_receipt`) plus strictly anchored OCR-only `vat_invoice` field repair.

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
  // When true, independent classification and anchored repair only run on OCR-backed materials (photos / scanned PDFs),
  // never on clean text-layer PDFs (e.g. payment_screenshot, photographed taxi_receipt).
  ocrOnly?: boolean;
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

const CLOCK_STRICT = /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/;

export function parseClockTime(raw: string): string | null {
  const cleaned = normalise(raw);
  const match = CLOCK_STRICT.exec(cleaned);
  if (!match) return null;
  const hour = Number(match[1]);
  if (hour > 23) return null;
  const padded = String(hour).padStart(2, '0');
  return match[3] !== undefined ? `${padded}:${match[2]}:${match[3]}` : `${padded}:${match[2]}`;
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

// ---- dining_receipt handler ----

const DINING_RECEIPT_SCHEMA_PROMPT = `当材料是餐饮小票/消费小票/顾客联（dining_receipt）时，返回 JSON：
{
  "kind": "dining_receipt",
  "merchantName": { "value": "商户名称", "quote": "原文" } | null,
  "receiptDate": { "value": "YYYY-MM-DD", "quote": "原文" } | null,
  "receiptTime": { "value": "HH:MM 或 HH:MM:SS", "quote": "原文" } | null,
  "originalTotal": { "value": "原价合计，两位小数", "quote": "原文" } | null,
  "discount": { "value": "优惠金额，两位小数（正数）", "quote": "原文" } | null,
  "paidAmount": { "value": "实付/实收/应付金额，两位小数如 128.50", "quote": "原文" } | null
}
注意：仅当小票明确印出实付/实收/应付/合计金额时填写 paidAmount，严禁由菜品单价或原价与优惠反算实付金额；看不清的金额或日期必须填 null。`;

const diningReceiptHandler: LlmKindHandler = {
  kind: 'dining_receipt',
  allowIndependentClassification: true,
  allowAnchoredRepair: () => true,
  schemaPrompt: DINING_RECEIPT_SCHEMA_PROMPT,

  judge(raw, context) {
    const candidates: Candidate[] = [];
    const add = (key: string, value: string, quote: string) => {
      candidates.push(modelCandidate(key, value, quote, context));
    };

    const merchant = readQuotedField(raw, 'merchantName');
    if (merchant) add('merchantName', merchant.value, merchant.quote);

    const dateQuoted = readQuotedField(raw, 'receiptDate');
    const receiptDate = dateQuoted ? parseStrictCalendarDate(dateQuoted.value) : null;
    if (dateQuoted && receiptDate) add('receiptDate', receiptDate, dateQuoted.quote);

    const timeQuoted = readQuotedField(raw, 'receiptTime');
    const receiptTime = timeQuoted ? parseClockTime(timeQuoted.value) : null;
    if (timeQuoted && receiptTime) add('receiptTime', receiptTime, timeQuoted.quote);

    const originalQuoted = readQuotedField(raw, 'originalTotal');
    const originalCents = originalQuoted ? parsePositiveMoneyCents(originalQuoted.value) : null;
    if (originalQuoted && originalCents !== null) add('originalTotal', money(originalCents), originalQuoted.quote);

    const discountQuoted = readQuotedField(raw, 'discount');
    const discountCents = discountQuoted ? parseNonNegativeMoneyCents(normalise(discountQuoted.value).replace(/^[-−]\s*/, '')) : null;
    if (discountQuoted && discountCents !== null) add('discount', money(discountCents), discountQuoted.quote);

    const paidQuoted = readQuotedField(raw, 'paidAmount');
    const paidCents = paidQuoted ? parsePositiveMoneyCents(paidQuoted.value) : null;
    if (paidQuoted && paidCents !== null) add('paidAmount', money(paidCents), paidQuoted.quote);

    if (candidates.length === 0) return null;

    return buildL2Recognised({ kind: 'dining_receipt', kindLabel: '餐饮小票', candidates, findings: [], context });
  },
};

// ---- payment_screenshot handler ----

const PAYMENT_SCREENSHOT_SCHEMA_PROMPT = `当材料是手机支付成功截图（支付宝/微信支付/银行 App 支付/付款/交易成功页，payment_screenshot）时，返回 JSON：
{
  "kind": "payment_screenshot",
  "isRefund": false,
  "status": { "value": "交易状态如 支付成功/交易成功", "quote": "原文" } | null,
  "amount": { "value": "实付正数金额，两位小数如 178.48（忽略页面上的负号）", "quote": "原文" } | null,
  "payDate": { "value": "YYYY-MM-DD", "quote": "原文" } | null,
  "payTime": { "value": "HH:MM 或 HH:MM:SS", "quote": "原文" } | null,
  "payee": { "value": "收款方/商户全称", "quote": "原文" } | null,
  "transactionNumber": { "value": "交易单号或订单号（至少 10 位字母数字）", "quote": "原文" } | null
}
注意：退款截图（退款成功/已退款/退款到账/正号金额如 +178.48）、转入/收款、支付失败或待支付截图不是支付截图，必须返回 {"kind": "unknown"}；看不清的数字必须填 null。`;

const REFUND_OR_NON_PAYMENT = /(?:退款|已退|退回|全额退|撤单|撤销|关闭|交易关闭|支付失败|付款失败|交易失败|待支付|待付款|转入|收款成功|收入)/;
const POSITIVE_SIGN_AMOUNT = /(?:^|[\s:：])\+\s*[¥￥]?\d/;
const TRANSACTION_NUMBER = /^[0-9A-Za-z]{10,}$/;

function hasRefundSignal(raw: Record<string, unknown>, fields: readonly (QuotedValue | null)[]): boolean {
  if (raw['isRefund'] === true) return true;
  if (typeof raw['direction'] === 'string' && raw['direction'].trim().toLowerCase() !== 'payment') return true;
  const statusRaw = raw['status'];
  if (typeof statusRaw === 'string' && REFUND_OR_NON_PAYMENT.test(normalise(statusRaw))) return true;
  const statusQuoted = readQuotedField(raw, 'status');
  if (statusQuoted && (REFUND_OR_NON_PAYMENT.test(normalise(statusQuoted.value)) || REFUND_OR_NON_PAYMENT.test(normalise(statusQuoted.quote)))) {
    return true;
  }
  for (const field of fields) {
    if (!field) continue;
    if (REFUND_OR_NON_PAYMENT.test(normalise(field.value)) || REFUND_OR_NON_PAYMENT.test(normalise(field.quote))) return true;
  }
  return false;
}

const paymentScreenshotHandler: LlmKindHandler = {
  kind: 'payment_screenshot',
  allowIndependentClassification: true,
  ocrOnly: true,
  allowAnchoredRepair: ({ ocrBacked }) => ocrBacked,
  schemaPrompt: PAYMENT_SCREENSHOT_SCHEMA_PROMPT,

  judge(raw, context) {
    if (!context.ocrBacked) return null;

    const amountQuoted = readQuotedField(raw, 'amount');
    const payDateQuoted = readQuotedField(raw, 'payDate');
    const payTimeQuoted = readQuotedField(raw, 'payTime');
    const payeeQuoted = readQuotedField(raw, 'payee');
    const txQuoted = readQuotedField(raw, 'transactionNumber');

    // Refund / incoming / failed screenshots are never accepted as payments.
    if (hasRefundSignal(raw, [amountQuoted, payDateQuoted, payTimeQuoted])) return null;
    if (
      amountQuoted &&
      (POSITIVE_SIGN_AMOUNT.test(normalise(amountQuoted.value)) || POSITIVE_SIGN_AMOUNT.test(normalise(amountQuoted.quote)))
    ) {
      return null;
    }

    const candidates: Candidate[] = [];
    const values: Record<string, string> = {};
    const add = (key: string, value: string, quote: string) => {
      values[key] = value;
      candidates.push(modelCandidate(key, value, quote, context));
    };

    if (amountQuoted) {
      const stripped = normalise(amountQuoted.value).replace(/^[-−]\s*/, '');
      const amountCents = parsePositiveMoneyCents(stripped);
      if (amountCents !== null) add('amount', money(amountCents), amountQuoted.quote);
    }

    const payDate = payDateQuoted ? parseStrictCalendarDate(payDateQuoted.value) : null;
    if (payDateQuoted && payDate) add('payDate', payDate, payDateQuoted.quote);

    const payTime = payTimeQuoted ? parseClockTime(payTimeQuoted.value) : null;
    if (payTimeQuoted && payTime) add('payTime', payTime, payTimeQuoted.quote);

    if (payeeQuoted) add('payee', payeeQuoted.value, payeeQuoted.quote);

    if (txQuoted) {
      const cleanedTx = normalise(txQuoted.value).replace(/\s+/g, '');
      if (TRANSACTION_NUMBER.test(cleanedTx)) add('transactionNumber', cleanedTx, txQuoted.quote);
    }

    if (candidates.length === 0) return null;
    if (KINDS.payment_screenshot.check?.(values)) return null;

    return buildL2Recognised({ kind: 'payment_screenshot', kindLabel: '支付截图', candidates, findings: [], context });
  },
};

// ---- taxi_receipt handler ----

const TAXI_RECEIPT_SCHEMA_PROMPT = `当材料是拍照的纸质出租车车费发票（taxi_receipt）时，返回 JSON：
{
  "kind": "taxi_receipt",
  "invoiceCode": { "value": "10 位或 12 位数字发票代码", "quote": "原文" } | null,
  "invoiceNumber": { "value": "8 位数字发票号码", "quote": "原文" } | null,
  "travelDate": { "value": "YYYY-MM-DD（票面若印 YY-MM-DD 请照实填写或补全为 20YY-MM-DD）", "quote": "原文" } | null,
  "totalAmount": { "value": "实付正数金额，两位小数如 32.00", "quote": "原文" } | null,
  "plate": { "value": "车号/车牌号", "quote": "原文" } | null,
  "boardTime": { "value": "上车时间 HH:MM", "quote": "原文" } | null,
  "alightTime": { "value": "下车时间 HH:MM", "quote": "原文" } | null,
  "distance": { "value": "里程如 11.4 km", "quote": "原文" } | null,
  "city": { "value": "仅当票面/票头明确印出城市名时填写，禁止凭地标或车牌猜测", "quote": "原文" } | null
}
注意：模糊、折痕或反光看不清的数字必须填 null（宁缺毋猜）；严禁编造发票代码或发票号码。`;

const SHORT_TAXI_DATE = /^(\d{2})[-./](\d{1,2})[-./](\d{1,2})$/;
const TAXI_DISTANCE = /^(\d+(?:\.\d+)?)\s*(?:km|公里)$/i;

function parseTaxiDate(raw: string): { date: string; derived: boolean } | null {
  const full = parseStrictCalendarDate(raw);
  if (full) return { date: full, derived: false };
  const cleaned = normalise(raw);
  const short = SHORT_TAXI_DATE.exec(cleaned);
  if (!short) return null;
  const parsed = isoDate(2000 + Number(short[1]), Number(short[2]), Number(short[3]));
  return parsed ? { date: parsed, derived: true } : null;
}

function validatedExplicitCity(quoted: QuotedValue | null): { value: string; quote: string } | null {
  if (!quoted) return null;
  const city = normalise(quoted.value);
  if (!CITY_NAME_SHAPE.test(city) || NON_CITY_ADMIN.test(city)) return null;
  const core = city.replace(/市$/, '');
  if (core.length < 2) return null;
  const quoteNorm = normalise(quoted.quote);
  return quoteNorm.includes(core) ? { value: city, quote: quoted.quote } : null;
}

const taxiReceiptHandler: LlmKindHandler = {
  kind: 'taxi_receipt',
  allowIndependentClassification: true,
  ocrOnly: true,
  allowAnchoredRepair: ({ ocrBacked }) => ocrBacked,
  schemaPrompt: TAXI_RECEIPT_SCHEMA_PROMPT,

  judge(raw, context) {
    if (!context.ocrBacked) return null;

    const candidates: Candidate[] = [];
    const findings: Finding[] = [];
    const values: Record<string, string> = {};
    const add = (key: string, value: string, quote: string, evidence: Candidate['evidence'] = 'explicit') => {
      values[key] = value;
      candidates.push(modelCandidate(key, value, quote, context, evidence));
    };

    const codeQuoted = readQuotedField(raw, 'invoiceCode');
    let validCode: string | null = null;
    if (codeQuoted) {
      const cleaned = normalise(codeQuoted.value).replace(/\s+/g, '');
      const checkErr = KINDS.taxi_receipt.check?.({ invoiceCode: cleaned }) ?? null;
      if (checkErr) {
        findings.push({ kind: 'validation', code: 'invalid_invoice_code', message: checkErr });
      } else {
        validCode = cleaned;
        add('invoiceCode', cleaned, codeQuoted.quote);
      }
    }

    const numberQuoted = readQuotedField(raw, 'invoiceNumber');
    if (numberQuoted) {
      const cleaned = normalise(numberQuoted.value).replace(/\s+/g, '');
      const checkErr = KINDS.taxi_receipt.check?.({ invoiceNumber: cleaned }) ?? null;
      if (checkErr) {
        findings.push({ kind: 'validation', code: 'invalid_invoice_number', message: checkErr });
      } else {
        add('invoiceNumber', cleaned, numberQuoted.quote);
      }
    }

    const dateQuoted = readQuotedField(raw, 'travelDate');
    if (dateQuoted) {
      const parsed = parseTaxiDate(dateQuoted.value);
      if (parsed) {
        add('travelDate', parsed.date, dateQuoted.quote, parsed.derived ? 'derived' : 'explicit');
      } else {
        findings.push({ kind: 'validation', code: 'invalid_date', message: `日期「${dateQuoted.value}」不是有效日期，请对照原件修正。` });
      }
    }

    const amountQuoted = readQuotedField(raw, 'totalAmount');
    if (amountQuoted) {
      const amountCents = parsePositiveMoneyCents(amountQuoted.value);
      if (amountCents !== null) {
        add('totalAmount', money(amountCents), amountQuoted.quote);
      } else {
        findings.push({ kind: 'validation', code: 'invalid_amount', message: `金额「${amountQuoted.value}」不是有效的正金额，请对照原件修正。` });
      }
    }

    const plateQuoted = readQuotedField(raw, 'plate');
    if (plateQuoted) add('plate', normalise(plateQuoted.value).replace(/\s+/g, ''), plateQuoted.quote);

    for (const key of ['boardTime', 'alightTime'] as const) {
      const timeQuoted = readQuotedField(raw, key);
      const time = timeQuoted ? parseClockTime(timeQuoted.value) : null;
      if (timeQuoted && time) add(key, time, timeQuoted.quote);
    }

    const distanceQuoted = readQuotedField(raw, 'distance');
    if (distanceQuoted) {
      const match = TAXI_DISTANCE.exec(normalise(distanceQuoted.value));
      if (match?.[1]) add('distance', `${match[1]} km`, distanceQuoted.quote);
    }

    const explicitCity = validatedExplicitCity(readQuotedField(raw, 'city'));
    const codeCity = validCode ? cityOfInvoiceCode(validCode) : null;
    if (explicitCity) {
      add('city', explicitCity.value, explicitCity.quote, 'explicit');
      if (codeCity && codeCity.replace(/市$/, '') !== explicitCity.value.replace(/市$/, '')) {
        findings.push({
          kind: 'advisory',
          code: 'city_mismatch',
          message: `发票代码的开票地区是${codeCity}，票头印的是${explicitCity.value}；请核对原件。`,
        });
      }
    } else if (codeCity && codeQuoted) {
      add('city', codeCity, codeQuoted.quote, 'derived');
    }

    if (candidates.length === 0 && findings.length === 0) return null;
    // Final defense-in-depth check against KINDS.taxi_receipt.check on adopted values.
    const finalErr = KINDS.taxi_receipt.check?.(values) ?? null;
    if (finalErr && !findings.some((f) => f.kind === 'validation')) {
      findings.push({ kind: 'validation', code: 'invalid_invoice_code', message: finalErr });
    }

    return buildL2Recognised({ kind: 'taxi_receipt', kindLabel: '出租车车费发票（照片）', candidates, findings, context });
  },
};

// ---- anchored vat_invoice repair handler ----

const VAT_INVOICE_REPAIR_SCHEMA_PROMPT = `当且仅当该拍照或扫描件已由规则或二维码锚定为全电发票（vat_invoice）时，修复读取缺失或读错的票面字段，返回 JSON：
{
  "kind": "vat_invoice",
  "invoiceNumber": { "value": "20 位数字发票号码", "quote": "原文" } | null,
  "issueDate": { "value": "YYYY-MM-DD", "quote": "原文" } | null,
  "invoiceType": { "value": "专票 或 普票", "quote": "原文" } | null,
  "buyerName": { "value": "购买方名称", "quote": "原文" } | null,
  "buyerTaxId": { "value": "购买方纳税人识别号（15-20位字母数字）", "quote": "原文" } | null,
  "sellerName": { "value": "销售方名称", "quote": "原文" } | null,
  "sellerTaxId": { "value": "销售方纳税人识别号（15-20位字母数字）", "quote": "原文" } | null,
  "itemName": { "value": "完整项目名称，含星号税收分类，如 *住宿服务*住宿费、*餐饮服务*餐费、*交通运输服务*客运服务费", "quote": "原文" } | null,
  "netAmount": { "value": "合计行不含税金额，两位小数", "quote": "原文" } | null,
  "taxAmount": { "value": "合计行税额，两位小数（免税/零税率写 0.00）", "quote": "原文" } | null,
  "totalAmount": { "value": "价税合计（小写），两位小数", "quote": "原文" } | null
}
注意：绝对不要用价税合计、不含税金额、税额三者互相反算；模糊或遮挡看不清的字段必须填 null（宁缺毋猜）。`;

const VAT_TAX_ID = /^[0-9A-Z]{15,20}$/;
const VAT_QR_FIELD_LABELS: Readonly<Record<string, string>> = {
  invoiceNumber: '发票号码',
  issueDate: '开票日期',
  totalAmount: '价税合计',
  invoiceType: '票种',
};

function normaliseVatInvoiceType(raw: string): '专票' | '普票' | null {
  const cleaned = normalise(raw).replace(/\s+/g, '');
  if (cleaned === '专票' || cleaned === '增值税专用发票' || cleaned === '电子发票(增值税专用发票)') return '专票';
  if (cleaned === '普票' || cleaned === '普通发票' || cleaned === '增值税普通发票' || cleaned === '电子发票(普通发票)') return '普票';
  return null;
}

// Strict 全电发票 QR anchor predicate reusing `einvoice.ts`'s `readQr`: must be type 31 (专票) or 32 (普票), carry a
// 20-digit 发票号码, and carry a valid calendar 开票日期.
export function readValidEinvoiceQr(codes: readonly string[]): Record<string, string> | null {
  for (const code of codes) {
    const qr = readQr(code);
    if (!qr) continue;
    const number = qr['invoiceNumber'] ?? '';
    const type = qr['invoiceType'] ?? '';
    const date = qr['issueDate'] ?? '';
    if (!/^\d{20}$/.test(number)) continue;
    if (type !== '专票' && type !== '普票') continue;
    if (!parseStrictCalendarDate(date)) continue;
    return qr;
  }
  return null;
}

const vatInvoiceHandler: LlmKindHandler = {
  kind: 'vat_invoice',
  // NEVER independently classify an unrecognised document as vat_invoice (ADR-0044 hard safety boundary).
  allowIndependentClassification: false,
  ocrOnly: true,
  allowAnchoredRepair({ ocrBacked, l1, codes }) {
    if (!ocrBacked) return false;
    if (l1.outcome === 'recognised' && l1.kind === 'vat_invoice') return true;
    return readValidEinvoiceQr(codes) !== null;
  },
  schemaPrompt: VAT_INVOICE_REPAIR_SCHEMA_PROMPT,

  judge(raw, context) {
    if (!context.ocrBacked) return null;

    const candidates: Candidate[] = [];
    const findings: Finding[] = [];
    const add = (key: string, value: string, quote: string) => {
      candidates.push(modelCandidate(key, value, quote, context));
    };

    const itemQuoted = readQuotedField(raw, 'itemName');
    if (itemQuoted) {
      const cleanedItem = itemQuoted.value.trim().replace(/＊/g, '*');
      // Enforce v1 item scope (`vatItemCategory(itemName) !== null`): never admit out-of-scope invoices (e.g. 办公用品).
      if (vatItemCategory(cleanedItem) === null) return null;
      add('itemName', cleanedItem, itemQuoted.quote);
    }

    const numberQuoted = readQuotedField(raw, 'invoiceNumber');
    if (numberQuoted) {
      const cleaned = normalise(numberQuoted.value).replace(/\s+/g, '');
      const checkErr = KINDS.vat_invoice.check?.({ invoiceNumber: cleaned }) ?? null;
      if (checkErr) {
        findings.push({ kind: 'validation', code: 'invalid_invoice_number', message: checkErr });
      } else {
        add('invoiceNumber', cleaned, numberQuoted.quote);
      }
    }

    const dateQuoted = readQuotedField(raw, 'issueDate');
    if (dateQuoted) {
      const parsed = parseStrictCalendarDate(dateQuoted.value);
      if (parsed) {
        add('issueDate', parsed, dateQuoted.quote);
      } else {
        findings.push({ kind: 'validation', code: 'invalid_date', message: `开票日期「${dateQuoted.value}」不是有效日期，请对照原件修正。` });
      }
    }

    const typeQuoted = readQuotedField(raw, 'invoiceType');
    const invoiceType = typeQuoted ? normaliseVatInvoiceType(typeQuoted.value) : null;
    if (typeQuoted && invoiceType) add('invoiceType', invoiceType, typeQuoted.quote);

    for (const key of ['buyerName', 'sellerName'] as const) {
      const quoted = readQuotedField(raw, key);
      if (quoted) add(key, quoted.value, quoted.quote);
    }

    for (const key of ['buyerTaxId', 'sellerTaxId'] as const) {
      const quoted = readQuotedField(raw, key);
      if (!quoted) continue;
      const cleaned = normalise(quoted.value).replace(/\s+/g, '').toUpperCase();
      if (VAT_TAX_ID.test(cleaned)) add(key, cleaned, quoted.quote);
    }

    const netQuoted = readQuotedField(raw, 'netAmount');
    const netCents = netQuoted ? parsePositiveMoneyCents(netQuoted.value) : null;
    if (netQuoted && netCents !== null) add('netAmount', money(netCents), netQuoted.quote);

    const taxQuoted = readQuotedField(raw, 'taxAmount');
    const taxCents = taxQuoted ? parseNonNegativeMoneyCents(taxQuoted.value) : null;
    if (taxQuoted && taxCents !== null) add('taxAmount', money(taxCents), taxQuoted.quote);

    const totalQuoted = readQuotedField(raw, 'totalAmount');
    const totalCents = totalQuoted ? parsePositiveMoneyCents(totalQuoted.value) : null;
    if (totalQuoted && totalCents !== null) add('totalAmount', money(totalCents), totalQuoted.quote);

    if (candidates.length === 0 && findings.length === 0) return null;

    // Preserve QR candidates and advisories (match / differs / unreadable) identically to `einvoice.ts`.
    const qr = readValidEinvoiceQr(context.codes);
    if (!qr) {
      findings.push({ kind: 'advisory', code: 'qr_unreadable', message: '二维码无法识读，仅作提示：以票面为准' });
    } else {
      const face = new Map(candidates.map((c) => [c.key, c.value]));
      const agreed: string[] = [];
      const differed: string[] = [];
      for (const [key, value] of Object.entries(qr)) {
        candidates.push({ key, value, source: QR_SOURCE, parserVersion: einvoice.version, evidence: 'explicit', refs: [] });
        const text = face.get(key);
        if (text === undefined) continue;
        const label = VAT_QR_FIELD_LABELS[key] ?? key;
        if (text === value) agreed.push(label);
        else differed.push(`${label} 票面 ${text}，二维码 ${value}`);
      }
      if (differed.length > 0) {
        findings.push({ kind: 'advisory', code: 'qr_differs', message: `二维码与票面不一致，仅作提示，以票面为准：${differed.join('；')}` });
      } else if (agreed.length > 0) {
        findings.push({ kind: 'advisory', code: 'qr_match', message: `二维码核对一致：${agreed.join('、')}` });
      }
    }

    // Exact-cent conservation check (net + tax === total); never back-calculate missing amounts.
    const qrTotalCents = qr?.['totalAmount'] ? cents(qr['totalAmount']) : null;
    const effectiveTotalCents = totalCents ?? qrTotalCents;
    if (netCents !== null && taxCents !== null && effectiveTotalCents !== null && netCents + taxCents !== effectiveTotalCents) {
      findings.push({
        kind: 'validation',
        code: 'total_not_conserved',
        message: `不含税金额 ${money(netCents)} + 税额 ${money(taxCents)} ≠ 价税合计 ${money(effectiveTotalCents)}。`,
      });
    }

    const effectiveType = invoiceType ?? qr?.['invoiceType'] ?? null;
    const kindLabel = effectiveType ? `全电发票（${effectiveType}）` : '全电发票';
    return buildL2Recognised({ kind: 'vat_invoice', kindLabel, candidates, findings, context });
  },
};

// Registry of L2 kind handlers. #482 registers ride_itinerary and hotel_folio; #483 adds receipts and anchored vat_invoice.
export const LLM_KIND_HANDLERS: Partial<Readonly<Record<MaterialKind, LlmKindHandler>>> = {
  ride_itinerary: rideItineraryHandler,
  hotel_folio: hotelFolioHandler,
  dining_receipt: diningReceiptHandler,
  payment_screenshot: paymentScreenshotHandler,
  taxi_receipt: taxiReceiptHandler,
  vat_invoice: vatInvoiceHandler,
};

export function independentClassificationHandlers(ocrBacked = true): LlmKindHandler[] {
  return Object.values(LLM_KIND_HANDLERS).filter(
    (h): h is LlmKindHandler => Boolean(h?.allowIndependentClassification) && (!h.ocrOnly || ocrBacked),
  );
}

export function handlerForKind(kind: string): LlmKindHandler | null {
  return (LLM_KIND_HANDLERS as Record<string, LlmKindHandler | undefined>)[kind] ?? null;
}
