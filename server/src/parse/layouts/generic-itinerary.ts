import { cents, isoDate } from '../../money-date';
import { allJoinedRows, matchSpan, type ParseDoc, type TextObservation } from '../doc';
import type { Layout } from '../layout';
import { parseDatedItinerary, type DateRange, type DatedColumn, type ItinerarySummary } from './dated-itinerary';
import { itineraryTable, rowTolerance, type ItineraryTable } from './itinerary-table';

// `ride_itinerary/generic`: generic header-driven 行程单 parser (ADR-0044, L1 generic band).
// Runs only when zero exact layouts match. Recognises standard ride-hailing itineraries across long-tail platforms
// (Caocao own face, T3, Meituan, Shouqi, Xiangdao, etc.) by itinerary title + synonym table column headers, and gates
// leg adoption through the shared all-or-nothing deterministic checks (`dated-itinerary.ts`).

const KIND = 'ride_itinerary';
const NAME = 'generic';
const VERSION = '1';

type GenericColumn = DatedColumn | 'ignored';

// Title anchor: short heading containing 行程单 / 行程报销单 (excludes long footnote sentences).
const TITLE = /^.{0,24}行程(?:报销)?单.{0,12}$/;

const BULLET = '[·•|]?';
const APPLY_DATE_STRICT = new RegExp(
  `^${BULLET}(?:申请日期|申请时间|开具日期|开票日期|打印日期|生成日期|导出日期):?(\\d{4})([-/.])(\\d{2})\\2(\\d{2})(?:T?(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?)?$`,
);
const APPLY_DATE_LOOSE = new RegExp(
  `^${BULLET}(?:申请日期|申请时间|开具日期|开票日期|打印日期|生成日期|导出日期):?(\\d{4})(?:([-/.])(\\d{1,2})\\2(\\d{1,2})|年(\\d{1,2})月(\\d{1,2})日)$`,
);
const DATE_RANGE = new RegExp(
  `^${BULLET}(?:行程起止日期|行程起止时间|行程日期|行程时间|起止日期|用车日期):?(\\d{4})([-/.])(\\d{2})\\2(\\d{2})(?:至|到|~|～|-|—)(\\d{4})([-/.])(\\d{2})\\6(\\d{2})$`,
);

const TOTAL_LABEL = '(?:(?:行程|总|消费|可开票|开票|实付|应付|支付|订单)?(?:金额)?(?:合计|总计)(?:金额)?|(?:行程|订单|消费|可开票|开票|实付|应付)?总金额|(?:合计|总计)车费)';
const COMBINED_COUNT_FIRST = new RegExp(
  `^${BULLET}(?:(?:行程)?(?:总计|汇总|合计):)?共计?(\\d+)(?:单|笔|次|条)(?:行程)?[,，;；]?${TOTAL_LABEL}:?¥?([\\d,]+\\.\\d{2})元?(?:\\([^)]*\\))?$`,
);
const COMBINED_TOTAL_FIRST = new RegExp(
  `^${BULLET}${TOTAL_LABEL}:?¥?([\\d,]+\\.\\d{2})元?[,，;；]?共计?(\\d+)(?:单|笔|次|条)(?:行程)?(?:\\([^)]*\\))?$`,
);
const SEPARATE_COUNT = new RegExp(
  `^${BULLET}(?:(?:行程(?:笔数|单数|次数|数量|总数)|总(?:单数|笔数|行程数)|订单数(?:量)?|行程数):?(\\d+)(?:单|笔|次|条)?|(?:行程(?:总计|汇总):)?共计?(\\d+)(?:单|笔|次|条)(?:行程)?)$`,
);
const SEPARATE_TOTAL = new RegExp(`^${BULLET}${TOTAL_LABEL}:?¥?([\\d,]+\\.\\d{2})元?(?:\\([^)]*\\))?$`);

const UNIT = '(?:\\([^)]*\\)|\\[[^\\]]*\\])?';

const SHARED_COLUMNS: readonly (readonly [RegExp, GenericColumn])[] = [
  [new RegExp(`^(?:上车时间|用车时间|乘车时间|出发时间|开始时间|行程时间|下单时间|预约时间|发车时间|日期时间|乘车日期|用车日期|出行日期|出行时间|时间)${UNIT}$`), 'time'],
  [/^(?:服务方|服务商|承运方|承运商|服务提供方|网约车平台|平台|运营商|渠道|供应方|供应商)$/, 'carrier'],
  [/^(?:车型|业务类型|服务类型|车辆类型|品类|车类|产品类型)$/, 'carType'],
  [/^(?:城市|用车城市|出行城市|乘车城市|所在城市|服务城市)$/, 'city'],
  [/^(?:起点|上车地点|上车地|上车地址|出发地|出发地点|出发地址|始发地)$/, 'origin'],
  [/^(?:终点|下车地点|下车地|下车地址|目的地|目的地点|到达地|到达地点|到达地址)$/, 'destination'],
  [new RegExp(`^(?:里程|行驶里程|行程里程|距离|公里数)${UNIT}$`), 'distance'],
  [new RegExp(`^(?:备注|说明|订单号|订单编号|行程单号|单号|状态|订单状态|开票状态|发票状态|时长|行程时长|用时|耗时|支付方式|原价|优惠|优惠金额|折扣|折扣金额|减免|减免金额|附加费|高速费|路桥费|停车费|乘车人|乘客|下单人|手机号|联系电话|结束时间|下车时间|到达时间)${UNIT}$`), 'ignored'],
];

const BILLABLE_AMOUNT = new RegExp(`^(?:可开票金额|开票金额|实付金额|应付金额|支付金额|结算金额)${UNIT}$`);
const GENERAL_AMOUNT = new RegExp(`^(?:(?:行程|订单|消费|总|单程)?金额|车费|打车费|行程费用|费用)${UNIT}$`);

const WRAPPING = new Set<GenericColumn>(['time', 'carrier', 'carType', 'city', 'origin', 'destination', 'distance', 'amount']);

// When a table prints both a gross/order amount column and a billable/paid amount column (e.g. 订单金额 + 优惠金额 +
// 实付金额), prefer the billable/paid column as `amount` and keep the gross column as an ignored column boundary so
// neighbouring columns never contaminate each other.
const BILLABLE_TABLE = itineraryTable<GenericColumn>({
  columns: [...SHARED_COLUMNS, [BILLABLE_AMOUNT, 'amount'], [GENERAL_AMOUNT, 'ignored']],
  required: ['time', 'origin', 'destination', 'amount'],
  wrapping: WRAPPING,
  repeatedHeader: true,
  headerTolerance: 6,
});

const STANDARD_TABLE = itineraryTable<GenericColumn>({
  columns: [...SHARED_COLUMNS, [GENERAL_AMOUNT, 'amount']],
  required: ['time', 'origin', 'destination', 'amount'],
  wrapping: WRAPPING,
  repeatedHeader: true,
  headerTolerance: 6,
});

function tableOf(doc: ParseDoc): ItineraryTable<GenericColumn> | null {
  if (BILLABLE_TABLE.hasHeader(doc)) return BILLABLE_TABLE;
  if (STANDARD_TABLE.hasHeader(doc)) return STANDARD_TABLE;
  return null;
}

function summaryOf(doc: ParseDoc): ItinerarySummary | null {
  const lines = allJoinedRows(doc, rowTolerance(doc));
  const countFirst = matchSpan(lines, COMBINED_COUNT_FIRST);
  if (countFirst) {
    const total = cents(countFirst.match[2] ?? '');
    if (total !== null) return { count: Number(countFirst.match[1]), total, observations: countFirst.span.observations };
  }
  const totalFirst = matchSpan(lines, COMBINED_TOTAL_FIRST);
  if (totalFirst) {
    const total = cents(totalFirst.match[1] ?? '');
    if (total !== null) return { count: Number(totalFirst.match[2]), total, observations: totalFirst.span.observations };
  }
  const countSpan = matchSpan(lines, SEPARATE_COUNT);
  const totalSpan = matchSpan(lines, SEPARATE_TOTAL);
  if (countSpan && totalSpan) {
    const count = Number(countSpan.match[1] ?? countSpan.match[2]);
    const total = cents(totalSpan.match[1] ?? '');
    if (total !== null) return { count, total, observations: [...countSpan.span.observations, ...totalSpan.span.observations] };
  }
  return null;
}

function applyDateOf(doc: ParseDoc): { value: string; observations: readonly TextObservation[] } | null {
  const lines = allJoinedRows(doc, rowTolerance(doc));
  const strict = matchSpan(lines, APPLY_DATE_STRICT);
  if (strict) {
    const value = isoDate(Number(strict.match[1]), Number(strict.match[3]), Number(strict.match[4]));
    if (value) return { value, observations: strict.span.observations };
  }
  const loose = matchSpan(lines, APPLY_DATE_LOOSE);
  if (loose) {
    const month = Number(loose.match[3] ?? loose.match[5]);
    const day = Number(loose.match[4] ?? loose.match[6]);
    const value = isoDate(Number(loose.match[1]), month, day);
    if (value) return { value, observations: loose.span.observations };
  }
  return null;
}

function dateRangeOf(doc: ParseDoc): DateRange | null {
  const found = matchSpan(allJoinedRows(doc, rowTolerance(doc)), DATE_RANGE);
  if (!found) return null;
  const from = isoDate(Number(found.match[1]), Number(found.match[3]), Number(found.match[4]));
  const to = isoDate(Number(found.match[5]), Number(found.match[7]), Number(found.match[8]));
  return from && to ? { from, to } : null;
}

export const genericItinerary: Layout = {
  kind: KIND,
  name: NAME,
  band: 'generic',
  version: VERSION,
  label: '网约车行程单（通用）',

  recognise(doc) {
    return matchSpan(allJoinedRows(doc, rowTolerance(doc)), TITLE) !== null && tableOf(doc) !== null;
  },

  parse(doc) {
    const table = tableOf(doc) ?? STANDARD_TABLE;
    return parseDatedItinerary(doc, {
      name: NAME,
      label: '网约车行程单',
      version: VERSION,
      table,
      apply: applyDateOf(doc),
      summary: summaryOf(doc),
      cityFromRoute: 'fallback',
      allowRangeYear: true,
      dateRange: dateRangeOf(doc),
    });
  },
};
