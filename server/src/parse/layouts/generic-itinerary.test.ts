import { describe, expect, it, vi } from 'vitest';
import { dispatch, type Recognised } from '../dispatch';
import { normalise, type ParseDoc, type TextObservation } from '../doc';
import { caseDoc, editedCase } from '../testing/snapshot-cases';
import { LAYOUTS } from '.';

vi.mock('unpdf', () => {
  throw new Error('a layout test loaded pdfjs: read the document from a snapshot case');
});

const SOURCE = 'rule:ride_itinerary/generic';

function recognised(doc: ParseDoc): Recognised {
  const outcome = dispatch(doc, LAYOUTS);
  if (outcome.outcome !== 'recognised') throw new Error(`expected recognised, got ${JSON.stringify(outcome)}`);
  return outcome;
}

const values = (outcome: Recognised) => Object.fromEntries(outcome.candidates.map((c) => [c.key, c.value]));

function approxWidth(text: string, height: number): number {
  let width = 0;
  for (const ch of text) width += /[\u4e00-\u9fff\uff00-\uffef]/.test(ch) ? height : height * 0.55;
  return Math.max(height * 0.6, width);
}

type TableRow = readonly (readonly [number, string])[];
function buildDoc(pages: readonly (readonly { y: number; cells: TableRow; height?: number }[])[], mediaType: 'pdf' | 'image' = 'pdf'): ParseDoc {
  const observations: TextObservation[] = [];
  pages.forEach((rows, pageIndex) => {
    const page = pageIndex + 1;
    let seq = 1;
    for (const row of rows) {
      const height = row.height ?? 10;
      for (const [x, raw] of row.cells) {
        observations.push({
          id: `p${page}.${seq++}`,
          page,
          x,
          y: row.y,
          width: approxWidth(raw, height),
          height,
          text: normalise(raw),
          raw,
        });
      }
    }
  });
  return { mediaType, pageCount: pages.length, codes: [], observations };
}

describe('ride_itinerary/generic', () => {
  it('parses the Caocao own-face itinerary (m06) via the generic band', () => {
    const outcome = recognised(caseDoc('fixture-m06-caocao-itinerary'));
    expect(outcome).toMatchObject({
      kind: 'ride_itinerary',
      layout: 'generic',
      kindLabel: '网约车行程单',
      missing: [],
      findings: [],
    });
    expect(values(outcome)).toEqual({
      applyDate: '2026-08-11',
      segmentCount: '1',
      itineraryTotal: '38.40',
      'segments[0].date': '2026-08-11',
      'segments[0].time': '14:05',
      'segments[0].carType': '舒适型',
      'segments[0].city': '上海市',
      'segments[0].origin': '浦东机场',
      'segments[0].destination': '张江',
      'segments[0].amount': '38.40',
    });
    for (const c of outcome.candidates) expect(c).toMatchObject({ source: SOURCE, evidence: 'explicit' });
  });

  it('never collides with exact itinerary layouts (Amap, Didi, Didi third-party, Baidu, Ruqi)', () => {
    expect(recognised(caseDoc('fixture-m04-amap-itinerary'))).toMatchObject({ kind: 'ride_itinerary', layout: 'amap' });
    expect(recognised(caseDoc('fixture-r205-amap-itinerary-wrapped'))).toMatchObject({ kind: 'ride_itinerary', layout: 'amap' });
    expect(recognised(caseDoc('didi-itinerary-single-page'))).toMatchObject({ kind: 'ride_itinerary', layout: 'didi' });
    expect(recognised(editedCase('didi-itinerary-single-page', { '滴滴出行-行程单': '第三方网约车服务提供方曹操出行—行程单' }))).toMatchObject({
      kind: 'ride_itinerary',
      layout: 'didi',
      kindLabel: '曹操出行行程单',
    });
    expect(recognised(caseDoc('didi-itinerary-two-page-wrapped'))).toMatchObject({ kind: 'ride_itinerary', layout: 'didi' });
    expect(recognised(caseDoc('baidu-itinerary-wrapped'))).toMatchObject({ kind: 'ride_itinerary', layout: 'baidu' });
    expect(recognised(caseDoc('ruqi-itinerary-wrapped'))).toMatchObject({ kind: 'ride_itinerary', layout: 'ruqi' });
  });

  it('recognises T3-style synonym headers, slash/dot dates, ignored trailing columns, and image inputs', () => {
    const t3 = (mediaType: 'pdf' | 'image') =>
      buildDoc(
        [
          [
            { y: 780, cells: [[40, 'T3出行电子行程单']] },
            { y: 750, cells: [[40, '开具日期：2026/09/05'], [260, '共2笔行程，合计金额：¥68.50元']] },
            {
              y: 710,
              cells: [
                [30, '序号'],
                [80, '业务类型'],
                [150, '用车时间'],
                [240, '用车城市'],
                [300, '出发地'],
                [390, '目的地'],
                [470, '行驶里程(公里)'],
                [550, '订单金额(元)'],
                [630, '备注'],
              ],
            },
            {
              y: 670,
              cells: [
                [30, '1'],
                [80, '快享'],
                [150, '2026/09/03 08:15'],
                [240, '南京市'],
                [300, '南京南站'],
                [390, '新街口'],
                [470, '12.4'],
                [550, '¥32.50'],
                [630, '无'],
              ],
            },
            {
              y: 630,
              cells: [
                [30, '2'],
                [80, '快享'],
                [150, '2026.09.04 18:40:22'],
                [240, '南京市'],
                [300, '新街口'],
                [390, '禄口机场'],
                [470, '38.0'],
                [550, '36.00元'],
                [630, '高速'],
              ],
            },
          ],
        ],
        mediaType,
      );

    for (const mediaType of ['pdf', 'image'] as const) {
      const outcome = recognised(t3(mediaType));
      expect(outcome).toMatchObject({ kind: 'ride_itinerary', layout: 'generic', missing: [], findings: [] });
      expect(values(outcome)).toEqual({
        applyDate: '2026-09-05',
        segmentCount: '2',
        itineraryTotal: '68.50',
        'segments[0].date': '2026-09-03',
        'segments[0].time': '08:15',
        'segments[0].carType': '快享',
        'segments[0].city': '南京市',
        'segments[0].origin': '南京南站',
        'segments[0].destination': '新街口',
        'segments[0].amount': '32.50',
        'segments[1].date': '2026-09-04',
        'segments[1].time': '18:40:22',
        'segments[1].carType': '快享',
        'segments[1].city': '南京市',
        'segments[1].origin': '新街口',
        'segments[1].destination': '禄口机场',
        'segments[1].amount': '36.00',
      });
    }
  });

  it('recognises Meituan-style aggregator headers, preferring 实付金额 over 订单金额/优惠金额 and reading 服务商', () => {
    const meituan = buildDoc([
      [
        { y: 780, cells: [[40, '美团打车-行程单']] },
        { y: 750, cells: [[40, '申请时间：2026-09-10 10:00'], [260, '实付合计：72.30元，共2单']] },
        {
          y: 710,
          cells: [
            [20, '序号'],
            [70, '服务商'],
            [130, '车辆类型'],
            [200, '乘车时间'],
            [290, '所在城市'],
            [350, '上车地点'],
            [430, '下车地点'],
            [510, '订单金额(元)'],
            [590, '优惠金额(元)'],
            [670, '实付金额(元)'],
          ],
        },
        {
          y: 670,
          cells: [
            [20, '1'],
            [70, '曹操出行'],
            [130, '新能源'],
            [200, '2026-09-08 09:10'],
            [290, '成都市'],
            [350, '天府广场'],
            [430, '春熙路'],
            [510, '40.00'],
            [590, '5.00'],
            [670, '35.00'],
          ],
        },
        {
          y: 630,
          cells: [
            [20, '2'],
            [70, '阳光出行'],
            [130, '经济型'],
            [200, '2026-09-09 21:05'],
            [290, '成都市'],
            [350, '春熙路'],
            [430, '双流机场'],
            [510, '42.30'],
            [590, '5.00'],
            [670, '37.30'],
          ],
        },
      ],
    ]);

    const outcome = recognised(meituan);
    expect(outcome).toMatchObject({ kind: 'ride_itinerary', layout: 'generic', missing: [], findings: [] });
    expect(values(outcome)).toEqual({
      applyDate: '2026-09-10',
      segmentCount: '2',
      itineraryTotal: '72.30',
      'segments[0].date': '2026-09-08',
      'segments[0].time': '09:10',
      'segments[0].carrier': '曹操出行',
      'segments[0].carType': '新能源',
      'segments[0].city': '成都市',
      'segments[0].origin': '天府广场',
      'segments[0].destination': '春熙路',
      'segments[0].amount': '35.00',
      'segments[1].date': '2026-09-09',
      'segments[1].time': '21:05',
      'segments[1].carrier': '阳光出行',
      'segments[1].carType': '经济型',
      'segments[1].city': '成都市',
      'segments[1].origin': '春熙路',
      'segments[1].destination': '双流机场',
      'segments[1].amount': '37.30',
    });
  });

  it('recognises Shouqi-style separate count/total summary lines, weekdays in dates, and 行程时长 boundary column', () => {
    const shouqi = buildDoc([
      [
        { y: 780, cells: [[40, '首汽约车电子行程报销单']] },
        { y: 750, cells: [[40, '行程笔数：2笔'], [220, '总金额：120.00元']] },
        {
          y: 710,
          cells: [
            [30, '序号'],
            [90, '车型'],
            [170, '开始时间'],
            [290, '城市'],
            [350, '始发地'],
            [440, '到达地'],
            [530, '行程时长'],
            [610, '车费(元)'],
          ],
        },
        {
          y: 670,
          cells: [
            [30, '1'],
            [90, '舒适型'],
            [170, '2026-09-12 周六 09:30'],
            [290, '北京市'],
            [350, '北京南站'],
            [440, '国贸'],
            [530, '35分钟'],
            [610, '58.00'],
          ],
        },
        {
          y: 630,
          cells: [
            [30, '2'],
            [90, '舒适型'],
            [170, '2026-09-13 17:15 周日'],
            [290, '北京市'],
            [350, '国贸'],
            [440, '首都机场'],
            [530, '48分钟'],
            [610, '62.00'],
          ],
        },
      ],
    ]);

    const outcome = recognised(shouqi);
    expect(outcome).toMatchObject({ kind: 'ride_itinerary', layout: 'generic', missing: [], findings: [] });
    expect(values(outcome)).toEqual({
      segmentCount: '2',
      itineraryTotal: '120.00',
      'segments[0].date': '2026-09-12',
      'segments[0].time': '09:30',
      'segments[0].carType': '舒适型',
      'segments[0].city': '北京市',
      'segments[0].origin': '北京南站',
      'segments[0].destination': '国贸',
      'segments[0].amount': '58.00',
      'segments[1].date': '2026-09-13',
      'segments[1].time': '17:15',
      'segments[1].carType': '舒适型',
      'segments[1].city': '北京市',
      'segments[1].origin': '国贸',
      'segments[1].destination': '首都机场',
      'segments[1].amount': '62.00',
    });
  });

  it('recognises Xiangdao-style two-line header units and MM-DD dates resolved via 行程起止日期', () => {
    const xiangdao = buildDoc([
      [
        { y: 780, cells: [[40, '享道出行行程单']] },
        { y: 750, cells: [[40, '行程起止日期：2026-09-18 至 2026-09-20'], [320, '行程总计：共2次行程，总计55.00元']] },
        {
          y: 710,
          cells: [
            [30, '序号'],
            [90, '品类'],
            [170, '发车时间'],
            [260, '城市'],
            [330, '出发地点'],
            [420, '目的地点'],
          ],
        },
        { y: 715, cells: [[510, '里程'], [590, '费用']] },
        { y: 703, cells: [[510, '(km)'], [590, '(元)']] },
        {
          y: 665,
          cells: [
            [30, '1'],
            [90, '惠享'],
            [170, '09-18 08:20'],
            [260, '上海市'],
            [330, '虹桥火车站'],
            [420, '静安寺'],
            [510, '15.2'],
            [590, '26.50'],
          ],
        },
        {
          y: 625,
          cells: [
            [30, '2'],
            [90, '惠享'],
            [170, '09-19 19:05'],
            [260, '上海市'],
            [330, '静安寺'],
            [420, '陆家嘴'],
            [510, '9.8'],
            [590, '28.50'],
          ],
        },
      ],
    ]);

    const outcome = recognised(xiangdao);
    expect(outcome).toMatchObject({ kind: 'ride_itinerary', layout: 'generic', missing: [], findings: [] });
    expect(values(outcome)).toEqual({
      segmentCount: '2',
      itineraryTotal: '55.00',
      'segments[0].date': '2026-09-18',
      'segments[0].time': '08:20',
      'segments[0].carType': '惠享',
      'segments[0].city': '上海市',
      'segments[0].origin': '虹桥火车站',
      'segments[0].destination': '静安寺',
      'segments[0].amount': '26.50',
      'segments[1].date': '2026-09-19',
      'segments[1].time': '19:05',
      'segments[1].carType': '惠享',
      'segments[1].city': '上海市',
      'segments[1].origin': '静安寺',
      'segments[1].destination': '陆家嘴',
      'segments[1].amount': '28.50',
    });
    expect(outcome.candidates.find((c) => c.key === 'segments[0].date')).toMatchObject({
      source: 'rule:ride_itinerary/generic.year_from_range',
      evidence: 'derived',
    });
  });

  it('reads multi-page itineraries with repeated headers, shifted columns, wrapped cells, and trailing footers', () => {
    const multiPage = buildDoc([
      [
        { y: 780, cells: [[40, 'T3出行行程单']] },
        { y: 750, cells: [[40, '申请日期：2026-09-25'], [240, '共计3笔行程，合计95.60元']] },
        { y: 710, cells: [[30, '序号'], [100, '上车时间'], [220, '城市'], [290, '起点'], [420, '终点'], [540, '金额(元)']] },
        { y: 660, cells: [[30, '1'], [100, '2026-09-21'], [220, '杭州市'], [290, '杭州东站东广场'], [420, '西湖文化广场'], [540, '28.10']] },
        { y: 648, cells: [[100, '08:10:00'], [290, '网约车上客点'], [420, '南门入口']] },
        { y: 590, cells: [[30, '2'], [100, '2026-09-22'], [220, '杭州市'], [290, '西湖文化广场'], [420, '滨江物联网小镇'], [540, '35.50']] },
        { y: 578, cells: [[100, '14:25:00']] },
      ],
      [
        // Shifted column x-positions on page 2.
        { y: 740, cells: [[45, '序号'], [120, '上车时间'], [240, '城市'], [310, '起点'], [440, '终点'], [560, '金额(元)']] },
        { y: 690, cells: [[45, '3'], [120, '2026-09-23'], [240, '杭州市'], [310, '滨江物联网小镇'], [440, '萧山国际机场'], [560, '32.00']] },
        { y: 678, cells: [[120, '19:40:00'], [440, 'T4航站楼出发层']] },
        { y: 620, cells: [[540, '合计95.60元']] },
      ],
    ]);

    const outcome = recognised(multiPage);
    expect(outcome).toMatchObject({ kind: 'ride_itinerary', layout: 'generic', missing: [], findings: [] });
    expect(values(outcome)).toEqual({
      applyDate: '2026-09-25',
      segmentCount: '3',
      itineraryTotal: '95.60',
      'segments[0].date': '2026-09-21',
      'segments[0].time': '08:10:00',
      'segments[0].city': '杭州市',
      'segments[0].origin': '杭州东站东广场网约车上客点',
      'segments[0].destination': '西湖文化广场南门入口',
      'segments[0].amount': '28.10',
      'segments[1].date': '2026-09-22',
      'segments[1].time': '14:25:00',
      'segments[1].city': '杭州市',
      'segments[1].origin': '西湖文化广场',
      'segments[1].destination': '滨江物联网小镇',
      'segments[1].amount': '35.50',
      'segments[2].date': '2026-09-23',
      'segments[2].time': '19:40:00',
      'segments[2].city': '杭州市',
      'segments[2].origin': '滨江物联网小镇',
      'segments[2].destination': '萧山国际机场T4航站楼出发层',
      'segments[2].amount': '32.00',
    });

    // Restarting 序号 on page 2 (1 instead of 3) rejects the entire leg block.
    const restarted = {
      ...multiPage,
      observations: multiPage.observations.map((o) => (o.page === 2 && o.text === '3' ? { ...o, text: '1', raw: '1' } : o)),
    };
    const refused = recognised(restarted);
    expect(refused.findings.map((f) => f.code)).toEqual(['segment_index_unexpected.3']);
    expect(refused.candidates.filter((c) => c.key.startsWith('segments['))).toEqual([]);
  });

  it('recognises square-bracket column unit suffixes such as 里程[公里] and 金额[元]', () => {
    const bracketed = buildDoc([
      [
        { y: 780, cells: [[40, '通用网约车行程单']] },
        { y: 750, cells: [[40, '共1笔行程，合计42.80元']] },
        { y: 710, cells: [[30, '序号'], [90, '车型'], [170, '上车时间'], [280, '城市'], [350, '起点'], [440, '终点'], [520, '里程[公里]'], [600, '金额[元]']] },
        { y: 660, cells: [[30, '1'], [90, '快车'], [170, '2026-09-15 11:20'], [280, '苏州市'], [350, '苏州站'], [440, '金鸡湖'], [520, '13.5'], [600, '42.80']] },
      ],
    ]);

    const outcome = recognised(bracketed);
    expect(outcome).toMatchObject({ kind: 'ride_itinerary', layout: 'generic', missing: [], findings: [] });
    expect(values(outcome)).toMatchObject({
      segmentCount: '1',
      itineraryTotal: '42.80',
      'segments[0].date': '2026-09-15',
      'segments[0].city': '苏州市',
      'segments[0].origin': '苏州站',
      'segments[0].destination': '金鸡湖',
      'segments[0].amount': '42.80',
    });
  });

  describe('all-or-nothing deterministic validation refusals', () => {
    const legKeys = (outcome: Recognised) => outcome.candidates.filter((c) => c.key.startsWith('segments['));

    function twoLegDoc(overrides: {
      summary?: string | null;
      range?: string | null;
      leg1?: { no?: string; time?: string; origin?: string | null; destination?: string | null; amount?: string };
      leg2?: { no?: string; time?: string; origin?: string | null; destination?: string | null; amount?: string };
    } = {}): ParseDoc {
      const l1 = { no: '1', time: '2026-09-10 08:30', origin: '虹桥站', destination: '静安寺', amount: '30.00', ...overrides.leg1 };
      const l2 = { no: '2', time: '2026-09-11 18:15', origin: '静安寺', destination: '浦东机场', amount: '45.50', ...overrides.leg2 };
      const headerRow: [number, string][] = [];
      if (overrides.range) headerRow.push([40, overrides.range]);
      if (overrides.summary !== null) headerRow.push([280, overrides.summary ?? '共2笔行程，合计75.50元']);
      const rowCells = (l: typeof l1): [number, string][] => [
        [30, l.no],
        [100, l.time],
        [230, '上海市'],
        ...(l.origin === null ? [] : [[300, l.origin] as [number, string]]),
        ...(l.destination === null ? [] : [[410, l.destination] as [number, string]]),
        [520, l.amount],
      ];
      return buildDoc([
        [
          { y: 780, cells: [[40, '通用网约车行程单']] },
          ...(headerRow.length ? [{ y: 750, cells: headerRow }] : []),
          { y: 710, cells: [[30, '序号'], [100, '上车时间'], [230, '城市'], [300, '起点'], [410, '终点'], [520, '金额(元)']] },
          { y: 660, cells: rowCells(l1) },
          { y: 610, cells: rowCells(l2) },
        ],
      ]);
    }

    it.each([
      ['declared count disagrees with rows', { summary: '共3笔行程，合计75.50元' }, ['segment_rows_incomplete']],
      ['sequence skips a number', { leg2: { no: '3' } }, ['segment_index_unexpected.2']],
      ['impossible calendar date', { leg1: { time: '2026-02-30 08:30' } }, ['segment_field_unreadable.1.date']],
      ['impossible clock time', { leg2: { time: '2026-09-11 25:00' } }, ['segment_field_unreadable.2.date']],
      ['MM-DD without a header range', { leg1: { time: '09-10 08:30' } }, ['segment_year_undecided.1']],
      ['MM-DD with a reversed header range', { range: '行程起止日期：2026-09-12 至 2026-09-10', leg1: { time: '09-10 08:30' } }, ['segment_year_undecided.1']],
      ['MM-DD matching two years in range', { range: '行程起止日期：2025-09-10 至 2026-09-11', leg1: { time: '09-10 08:30' } }, ['segment_year_undecided.1']],
      ['zero amount', { leg2: { amount: '0.00' } }, ['segment_field_unreadable.2.amount']],
      ['unreadable amount', { leg2: { amount: '待结算' } }, ['segment_field_unreadable.2.amount']],
      ['one-cent total conservation mismatch', { summary: '共2笔行程，合计75.51元' }, ['segment_total_mismatch']],
      ['missing destination drops the whole leg block (no partial adoption)', { leg2: { destination: null } }, ['route_incomplete.2']],
      ['missing origin drops the whole leg block (no partial adoption)', { leg1: { origin: null } }, ['route_incomplete.1']],
    ] as const)('refuses the whole leg block on %s', (_label, overrides, expectedCodes) => {
      const outcome = recognised(twoLegDoc(overrides));
      expect(outcome.findings.map((f) => f.code)).toEqual(expectedCodes);
      expect(outcome.findings.every((f) => f.kind === 'validation')).toBe(true);
      expect(legKeys(outcome)).toEqual([]);
    });

    it('reports missing summary slots and refuses the legs when summary is absent', () => {
      const outcome = recognised(twoLegDoc({ summary: null }));
      expect(outcome.missing).toEqual(['segmentCount', 'itineraryTotal']);
      expect(outcome.findings.map((f) => f.code)).toEqual(['segment_rows_incomplete']);
      expect(legKeys(outcome)).toEqual([]);
    });
  });

  describe('missing-city handling without a city column', () => {
    it('derives city only when both endpoints start with the same municipal prefix, leaving landmarks/mismatches/provinces empty', () => {
      const noCityDoc = buildDoc([
        [
          { y: 780, cells: [[40, '享道出行行程单']] },
          { y: 750, cells: [[40, '共计5笔行程，合计150.00元']] },
          { y: 710, cells: [[30, '序号'], [100, '用车时间'], [240, '起点'], [400, '终点'], [560, '金额(元)']] },
          // 1. Both start with 杭州市 → derived 杭州市
          { y: 665, cells: [[30, '1'], [100, '2026-09-10 08:00'], [240, '杭州市西湖区文三路'], [400, '杭州市滨江区江南大道'], [560, '30.00']] },
          // 2. Famous landmarks without municipal prefix → stay empty (never guessed!)
          { y: 620, cells: [[30, '2'], [100, '2026-09-10 12:00'], [240, '陆家嘴东方明珠'], [400, '虹桥机场T2'], [560, '30.00']] },
          // 3. Only one endpoint carries a municipal prefix → stay empty
          { y: 575, cells: [[30, '3'], [100, '2026-09-10 15:00'], [240, '上海市浦东新区'], [400, '陆家嘴'], [560, '30.00']] },
          // 4. Different municipal prefixes → stay empty
          { y: 530, cells: [[30, '4'], [100, '2026-09-10 18:00'], [240, '杭州市西湖区'], [400, '上海市浦东新区'], [560, '30.00']] },
          // 5. Province-prefixed endpoints → stay empty
          { y: 485, cells: [[30, '5'], [100, '2026-09-10 21:00'], [240, '浙江省杭州市西湖区'], [400, '浙江省杭州市滨江区'], [560, '30.00']] },
        ],
      ]);

      const outcome = recognised(noCityDoc);
      expect(outcome).toMatchObject({ kind: 'ride_itinerary', layout: 'generic', missing: [], findings: [] });
      const vals = values(outcome);
      expect(vals['segments[0].city']).toBe('杭州市');
      expect(outcome.candidates.find((c) => c.key === 'segments[0].city')).toMatchObject({
        source: 'rule:ride_itinerary/generic.city_from_endpoints',
        evidence: 'derived',
      });
      expect(outcome.candidates.find((c) => c.key === 'segments[0].city')?.refs[0]?.observationIds).toHaveLength(2);
      for (const i of [1, 2, 3, 4]) {
        expect(vals[`segments[${i}].city`]).toBeUndefined();
        expect(vals[`segments[${i}].amount`]).toBe('30.00');
      }
    });
  });

  it('rejects non-itinerary documents and incomplete table headers', () => {
    expect(dispatch(caseDoc('fixture-m12-office-supplies-invoice'), LAYOUTS)).toMatchObject({ outcome: 'recognised', kind: 'vat_invoice', layout: 'einvoice' });
    expect(dispatch(caseDoc('fixture-m02-hotel-folio'), LAYOUTS)).toMatchObject({ outcome: 'recognised', kind: 'hotel_folio', layout: 'labelled' });
    expect(dispatch(caseDoc('fixture-m13-dining-receipt'), LAYOUTS)).toMatchObject({ outcome: 'recognised', kind: 'dining_receipt', layout: 'labelled' });

    // Missing itinerary title heading (footnote only does not qualify).
    const footnoteOnly = buildDoc([
      [
        { y: 780, cells: [[40, '出行费用明细']] },
        { y: 710, cells: [[30, '序号'], [100, '上车时间'], [230, '起点'], [350, '终点'], [470, '金额(元)']] },
        { y: 660, cells: [[30, '1'], [100, '2026-09-10 08:30'], [230, 'A'], [350, 'B'], [470, '20.00']] },
        { y: 600, cells: [[40, '本行程单仅作为报销参考材料，不能替代发票，请核对后使用。']] },
      ],
    ]);
    expect(dispatch(footnoteOnly, LAYOUTS)).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });

    // Missing required column (终点).
    const missingColumn = buildDoc([
      [
        { y: 780, cells: [[40, '行程单']] },
        { y: 710, cells: [[30, '序号'], [100, '上车时间'], [230, '起点'], [470, '金额(元)']] },
      ],
    ]);
    expect(dispatch(missingColumn, LAYOUTS)).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
  });

  it('uses scaled rowTolerance(doc) on jittered pixel-coordinate image inputs for title, applyDate, dateRange, and summary', () => {
    const obs = (id: string, x: number, y: number, raw: string, height = 24): TextObservation => ({
      id,
      page: 1,
      x,
      y,
      width: approxWidth(raw, height),
      height,
      text: normalise(raw),
      raw,
    });

    // Each header line is split into two OCR boxes with 6px vertical jitter (> default 3pt PDF tolerance, <= 12px scaled tolerance).
    const jitteredImage: ParseDoc = {
      mediaType: 'image',
      pageCount: 1,
      codes: [],
      observations: [
        obs('p1.1', 80, 1200, '享道出行电子行'),
        obs('p1.2', 260, 1194, '程单'),
        obs('p1.3', 80, 1120, '申请日期：'),
        obs('p1.4', 220, 1114, '2026-09-10'),
        obs('p1.5', 80, 1050, '行程起止日期：'),
        obs('p1.6', 280, 1044, '2026-09-01至2026-09-10'),
        obs('p1.7', 80, 980, '共1笔行程，'),
        obs('p1.8', 240, 974, '合计：42.00元'),
        obs('p1.9', 60, 880, '序号'),
        obs('p1.10', 180, 880, '上车时间'),
        obs('p1.11', 380, 880, '城市'),
        obs('p1.12', 490, 880, '起点'),
        obs('p1.13', 680, 880, '终点'),
        obs('p1.14', 860, 880, '金额(元)'),
        obs('p1.15', 60, 800, '1'),
        obs('p1.16', 180, 800, '09-05 08:30'),
        obs('p1.17', 380, 800, '上海市'),
        obs('p1.18', 490, 800, '虹桥火车站'),
        obs('p1.19', 680, 800, '徐家汇'),
        obs('p1.20', 860, 800, '42.00'),
      ],
    };

    const outcome = recognised(jitteredImage);
    expect(outcome).toMatchObject({ kind: 'ride_itinerary', layout: 'generic', missing: [], findings: [] });
    expect(values(outcome)).toEqual({
      applyDate: '2026-09-10',
      segmentCount: '1',
      itineraryTotal: '42.00',
      'segments[0].date': '2026-09-05',
      'segments[0].time': '08:30',
      'segments[0].city': '上海市',
      'segments[0].origin': '虹桥火车站',
      'segments[0].destination': '徐家汇',
      'segments[0].amount': '42.00',
    });
  });
});
