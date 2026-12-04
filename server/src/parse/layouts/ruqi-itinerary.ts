import { cents } from '../../money-date';
import { allJoinedRows, compact, matchSpan, type ParseDoc } from '../doc';
import type { Layout } from '../layout';
import { parseDatedItinerary, type DatedColumn, type ItinerarySummary } from './dated-itinerary';
import { itineraryTable, rowTolerance } from './itinerary-table';

const TABLE = itineraryTable<DatedColumn>({
  columns: [[/^车型$/, 'carType'], [/^用车时间$/, 'time'], [/^起点$/, 'origin'], [/^终点$/, 'destination'], [/^里程$/, 'distance'], [/^金额$/, 'amount']],
  required: ['carType', 'time', 'origin', 'destination', 'distance', 'amount'],
  wrapping: new Set(['carType', 'time', 'origin', 'destination', 'distance', 'amount']),
  repeatedHeader: true,
  headerTolerance: 6,
});

const CONTIGUOUS_SUMMARY = /^行程总计:共(\d+)次行程,合计([\d,]+\.\d{2})元$/;

function summaryOf(doc: ParseDoc): ItinerarySummary | null {
  const lines = allJoinedRows(doc, rowTolerance(doc));
  const contiguous = matchSpan(lines, CONTIGUOUS_SUMMARY);
  const contiguousTotal = contiguous?.match[2] ? cents(contiguous.match[2]) : null;
  if (contiguous && contiguousTotal !== null) {
    return { count: Number(contiguous.match[1]), total: contiguousTotal, observations: contiguous.span.observations };
  }
  for (const row of lines) {
    // The label is one run with holes; the count and total are painted over those holes as separate runs.
    const label = row.observations.find((o) => compact(o.text) === '行程总计:共次行程,合计');
    if (!label || !row.observations.some((o) => compact(o.text) === '元')) continue;
    const counts = row.observations.filter((o) => /^\d+$/.test(compact(o.text)));
    const totals = row.observations.filter((o) => cents(compact(o.text)) !== null);
    if (counts.length === 1 && totals.length === 1) {
      return { count: Number(compact(counts[0]!.text)), total: cents(compact(totals[0]!.text))!, observations: row.observations };
    }
  }
  return null;
}

export const ruqiItinerary: Layout = {
  kind: 'ride_itinerary', name: 'ruqi', version: '2', label: '如祺出行行程单',
  recognise: (doc) => !!matchSpan(allJoinedRows(doc, rowTolerance(doc)), /^如祺出行--行程单$/) && TABLE.hasHeader(doc),
  parse(doc) {
    const apply = matchSpan(allJoinedRows(doc, rowTolerance(doc)), /^申请日期:(\d{4}-\d{2}-\d{2})$/);
    return parseDatedItinerary(doc, {
      name: this.name, label: this.label, version: this.version, table: TABLE, cityFromRoute: true,
      apply: apply ? { value: apply.match[1]!, observations: apply.span.observations } : null,
      summary: summaryOf(doc),
    });
  },
};
