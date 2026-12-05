import { cents, isoDate, money } from '../../money-date';
import { normalise, type ParseDoc, type TextObservation } from '../doc';
import { evidenceRef, ruleSource, type Candidate, type Finding, type LayoutResult } from '../layout';
import { cellRaw, cellText, type ItineraryTable } from './itinerary-table';

// Baidu, Ruqi, and generic itineraries share positioned table parsing and all-or-nothing leg adoption: every declared
// trip must have contiguous 序号 1..n, a valid date, a positive amount, complete origin/destination routes, and per-leg
// amounts summing to the declared total to the cent.
export type DatedColumn = 'time' | 'carrier' | 'carType' | 'city' | 'origin' | 'destination' | 'distance' | 'amount';
export type ItinerarySummary = { count: number; total: number; observations: readonly TextObservation[] };
export type DateRange = { from: string; to: string };

const WEEKDAY = '(?:\\(?(?:周|星期)[一二三四五六日天]\\)?)';
const CLOCK = '((?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?)';
const FULL_DATE_SPACED = new RegExp(`^(\\d{4})([-/.])(\\d{1,2})\\2(\\d{1,2})(?:(?:\\s+${WEEKDAY})?(?:[T\\s]+${CLOCK})?(?:\\s*${WEEKDAY})?)?$`);
const FULL_DATE_CN_SPACED = new RegExp(`^(\\d{4})年(\\d{1,2})月(\\d{1,2})日(?:(?:\\s*${WEEKDAY})?(?:\\s*${CLOCK})?(?:\\s*${WEEKDAY})?)?$`);
const FULL_DATE_COMPACT = new RegExp(`^(\\d{4})([-/.])(\\d{2})\\2(\\d{2})(?:${WEEKDAY}?T?${CLOCK}?${WEEKDAY}?)?$`);
const MONTH_DAY_SPACED = new RegExp(`^(\\d{1,2})([-/.])(\\d{1,2})(?:(?:\\s+${WEEKDAY})?(?:[T\\s]+${CLOCK})?(?:\\s*${WEEKDAY})?)?$`);
const MONTH_DAY_COMPACT = new RegExp(`^(\\d{2})([-/.])(\\d{2})(?:${WEEKDAY}?T?${CLOCK}?${WEEKDAY}?)?$`);

export type UndecidedYearReason = 'no_range' | 'reversed' | 'outside' | 'ambiguous';
export const UNDECIDED_YEAR_REASONS: Readonly<Record<UndecidedYearReason, (range: string) => string>> = {
  no_range: () => '定不了年份：行程起止日期没读到',
  reversed: (range) => `定不了年份：行程起止日期 ${range} 起止颠倒`,
  outside: (range) => `不在行程起止日期 ${range} 内，定不了年份`,
  ambiguous: (range) => `在行程起止日期 ${range} 内对得上不止一个年份，没有采用`,
};

type ParsedLegTime =
  | { kind: 'explicit'; date: string; time?: string | undefined }
  | { kind: 'derived'; date: string; time?: string | undefined }
  | { kind: 'undecided'; monthDay: string; reason: UndecidedYearReason }
  | { kind: 'unreadable' };

export function yearFromRange(month: number, day: number, range: DateRange | null): { date: string } | { date: null; reason: UndecidedYearReason } {
  if (!range) return { date: null, reason: 'no_range' };
  if (range.from > range.to) return { date: null, reason: 'reversed' };
  const fits: string[] = [];
  for (let year = Number(range.from.slice(0, 4)); year <= Number(range.to.slice(0, 4)); year += 1) {
    const date = isoDate(year, month, day);
    if (date && date >= range.from && date <= range.to) fits.push(date);
  }
  const [only] = fits;
  if (fits.length === 1 && only) return { date: only };
  return { date: null, reason: fits.length === 0 ? 'outside' : 'ambiguous' };
}

function parseLegTime(observations: readonly TextObservation[] | undefined, allowRangeYear: boolean, dateRange: DateRange | null): ParsedLegTime {
  if (!observations?.length) return { kind: 'unreadable' };
  const spaced = observations.map((o) => o.text.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ');
  const compacted = cellText(observations);

  const fullMatch = FULL_DATE_SPACED.exec(spaced) ?? FULL_DATE_COMPACT.exec(compacted);
  if (fullMatch) {
    const date = isoDate(Number(fullMatch[1]), Number(fullMatch[3]), Number(fullMatch[4]));
    return date ? { kind: 'explicit', date, time: fullMatch[5] } : { kind: 'unreadable' };
  }
  const cnMatch = FULL_DATE_CN_SPACED.exec(spaced);
  if (cnMatch) {
    const date = isoDate(Number(cnMatch[1]), Number(cnMatch[2]), Number(cnMatch[3]));
    return date ? { kind: 'explicit', date, time: cnMatch[4] } : { kind: 'unreadable' };
  }
  if (allowRangeYear) {
    const mdMatch = MONTH_DAY_SPACED.exec(spaced) ?? MONTH_DAY_COMPACT.exec(compacted);
    if (mdMatch) {
      const month = Number(mdMatch[1]);
      const day = Number(mdMatch[3]);
      if (!isoDate(2024, month, day)) return { kind: 'unreadable' };
      const resolved = yearFromRange(month, day, dateRange);
      if (resolved.date !== null) return { kind: 'derived', date: resolved.date, time: mdMatch[4] };
      const monthDay = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      return { kind: 'undecided', monthDay, reason: resolved.reason };
    }
  }
  return { kind: 'unreadable' };
}

// Only an explicit municipal prefix counts; an address containing a city name later is not city evidence.
const MUNICIPAL_PREFIX = /^([\p{Script=Han}]{2,8}?市)/u;
export const NON_CITY_ADMIN = /(省|自治区|自治州|地区)/;

export function municipalPrefix(address: string | null | undefined): string | null {
  if (!address) return null;
  const hit = MUNICIPAL_PREFIX.exec(normalise(address))?.[1] ?? null;
  return hit && !NON_CITY_ADMIN.test(hit) ? hit : null;
}

export function sameRouteCity(origin: string | null | undefined, destination: string | null | undefined): string | null {
  const from = municipalPrefix(origin);
  return from && from === municipalPrefix(destination) ? from : null;
}

export function parseDatedItinerary<C extends string = DatedColumn>(doc: ParseDoc, options: {
  name: string;
  label: string;
  version: string;
  table: ItineraryTable<C>;
  summary: ItinerarySummary | null;
  apply: { value: string; observations: readonly TextObservation[] } | null;
  cityFromRoute?: boolean | 'fallback';
  allowRangeYear?: boolean;
  dateRange?: DateRange | null;
}): LayoutResult {
  const { name, label: kindLabel, version, table, summary, apply } = options;
  const source = ruleSource('ride_itinerary', name);
  const candidates: Candidate[] = [];
  const findings: Finding[] = [];
  const add = (key: string, value: string | null | undefined, observations: readonly TextObservation[], derivation?: string) => {
    if (value) {
      candidates.push({
        key,
        value,
        source: derivation ? ruleSource('ride_itinerary', name, derivation) : source,
        parserVersion: version,
        evidence: derivation ? 'derived' : 'explicit',
        refs: evidenceRef(observations),
      });
    }
  };
  if (apply) add('applyDate', apply.value, apply.observations);
  if (summary) {
    add('segmentCount', String(summary.count), summary.observations);
    add('itineraryTotal', money(summary.total), summary.observations);
  }
  const dateRange = options.dateRange ?? null;
  const rangeText = dateRange ? `${dateRange.from} 至 ${dateRange.to}` : '';
  const legs = table.legs(doc).map(({ index, cells }) => {
    const dated = cells as Partial<Record<DatedColumn, TextObservation[]>>;
    const parsedTime = parseLegTime(dated.time, options.allowRangeYear ?? false, dateRange);
    const amount = cents(cellText(dated.amount).replace(/元$/, ''));
    const origin = cellRaw(dated.origin);
    const destination = cellRaw(dated.destination);
    return {
      index,
      cells: dated,
      parsedTime,
      origin,
      destination,
      amount: amount !== null && amount > 0 ? amount : null,
    };
  });
  const refuse = (code: string, message: string) => findings.push({ kind: 'validation', code, message });
  if (!summary || summary.count <= 0 || legs.length !== summary.count) {
    refuse('segment_rows_incomplete', `逐段明细读到 ${legs.length} 行，行程单声明${summary ? ` ${summary.count} 笔` : '的笔数没读到'}；整块不采用。`);
  }
  legs.forEach((leg, i) => {
    const no = i + 1;
    if (leg.index !== no) refuse(`segment_index_unexpected.${no}`, `第 ${no} 段的序号读成了 ${leg.index}；整块不采用。`);
    if (leg.parsedTime.kind === 'unreadable') refuse(`segment_field_unreadable.${no}.date`, `第 ${no} 段的用车日期没读到有效值；整块不采用。`);
    else if (leg.parsedTime.kind === 'undecided') refuse(`segment_year_undecided.${no}`, `第 ${no} 段的上车日期 ${leg.parsedTime.monthDay} ${UNDECIDED_YEAR_REASONS[leg.parsedTime.reason](rangeText)}；整块不采用。`);
    if (leg.amount === null) refuse(`segment_field_unreadable.${no}.amount`, `第 ${no} 段的金额没读到；整块不采用。`);
    if (!leg.origin || !leg.destination) refuse(`route_incomplete.${no}`, `第 ${no} 段的起点或终点没有完整读到，不能用半截路线。`);
  });
  if (summary && legs.length > 0 && legs.every((leg) => leg.amount !== null)) {
    const sum = legs.reduce((acc, leg) => acc + (leg.amount ?? 0), 0);
    if (sum !== summary.total) refuse('segment_total_mismatch', `逐段金额合计 ${money(sum)}，行程单合计 ${money(summary.total)}，对不上；整块不采用。`);
  }
  if (findings.length > 0) return { kindLabel, candidates, findings };

  legs.forEach((leg, i) => {
    const at = (field: string) => `segments[${i}].${field}`;
    if (leg.parsedTime.kind === 'explicit' || leg.parsedTime.kind === 'derived') {
      add(at('date'), leg.parsedTime.date, leg.cells.time ?? [], leg.parsedTime.kind === 'derived' ? 'year_from_range' : undefined);
      add(at('time'), leg.parsedTime.time, leg.cells.time ?? []);
    }
    for (const field of ['carrier', 'carType', 'origin', 'destination'] as const) add(at(field), cellRaw(leg.cells[field]), leg.cells[field] ?? []);
    const explicitCity = cellRaw(leg.cells.city);
    if (options.cityFromRoute === true) {
      add(at('city'), sameRouteCity(leg.origin, leg.destination), [...(leg.cells.origin ?? []), ...(leg.cells.destination ?? [])], 'city_from_endpoints');
    } else if (options.cityFromRoute === 'fallback') {
      if (explicitCity) add(at('city'), explicitCity, leg.cells.city ?? []);
      else add(at('city'), sameRouteCity(leg.origin, leg.destination), [...(leg.cells.origin ?? []), ...(leg.cells.destination ?? [])], 'city_from_endpoints');
    } else {
      add(at('city'), explicitCity, leg.cells.city ?? []);
    }
    add(at('amount'), leg.amount === null ? null : money(leg.amount), leg.cells.amount ?? []);
  });
  return { kindLabel, candidates, findings };
}
