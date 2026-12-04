import { describe, expect, it } from 'vitest';
import { dispatch } from './dispatch';
import type { ParseDoc } from './doc';
import type { Layout } from './layout';

const DOC: ParseDoc = {
  mediaType: 'pdf',
  pageCount: 1,
  codes: [],
  observations: [{ id: 'p1.1', page: 1, x: 40, y: 700, width: 80, height: 12, text: '行程单', raw: '行程单' }],
};

function fakeLayout(name: string, options: { match: boolean; band?: 'exact' | 'generic'; label?: string }): Layout {
  return {
    kind: 'ride_itinerary',
    name,
    ...(options.band ? { band: options.band } : {}),
    version: '1',
    label: options.label ?? name,
    recognise: () => options.match,
    parse: () => ({ kindLabel: options.label ?? name, candidates: [], findings: [] }),
  };
}

describe('two-band L1 dispatch', () => {
  it('prefers an exact layout over a matching generic layout regardless of registry order', () => {
    let genericChecked = false;
    const generic: Layout = {
      ...fakeLayout('generic', { match: true, band: 'generic', label: '通用行程单' }),
      recognise: () => {
        genericChecked = true;
        return true;
      },
    };
    const exact = fakeLayout('exact_one', { match: true, label: '精确行程单' });

    const outcome = dispatch(DOC, [generic, exact]);
    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'ride_itinerary', layout: 'exact_one', kindLabel: '精确行程单' });
    expect(genericChecked).toBe(false);
  });

  it('blocks as ambiguous when multiple exact layouts match, without letting generic layouts participate or first-match win', () => {
    const first = fakeLayout('exact_a', { match: true, band: 'exact', label: '精确版式 A' });
    const second = fakeLayout('exact_b', { match: true, label: '精确版式 B' });
    const generic = fakeLayout('generic', { match: true, band: 'generic', label: '通用版式' });

    const outcome = dispatch(DOC, [generic, first, second]);
    expect(outcome.outcome).toBe('ambiguous');
    if (outcome.outcome !== 'ambiguous') throw new Error('expected ambiguous');
    expect(outcome.layouts.map((l) => [l.id, l.label])).toEqual([
      ['ride_itinerary/exact_a', '精确版式 A'],
      ['ride_itinerary/exact_b', '精确版式 B'],
    ]);
  });

  it('falls through to generic layouts only when zero exact layouts match', () => {
    const exactMiss = fakeLayout('exact_miss', { match: false });
    const genericHit = fakeLayout('generic_hit', { match: true, band: 'generic', label: '通用行程单' });
    const genericMiss = fakeLayout('generic_miss', { match: false, band: 'generic' });

    const outcome = dispatch(DOC, [exactMiss, genericHit, genericMiss]);
    expect(outcome).toMatchObject({ outcome: 'recognised', kind: 'ride_itinerary', layout: 'generic_hit', kindLabel: '通用行程单' });
  });

  it('blocks as ambiguous when multiple generic layouts match with no exact match', () => {
    const exactMiss = fakeLayout('exact_miss', { match: false });
    const genericA = fakeLayout('generic_a', { match: true, band: 'generic', label: '通用 A' });
    const genericB = fakeLayout('generic_b', { match: true, band: 'generic', label: '通用 B' });

    const outcome = dispatch(DOC, [exactMiss, genericA, genericB]);
    expect(outcome.outcome).toBe('ambiguous');
    if (outcome.outcome !== 'ambiguous') throw new Error('expected ambiguous');
    expect(outcome.layouts.map((l) => [l.id, l.label])).toEqual([
      ['ride_itinerary/generic_a', '通用 A'],
      ['ride_itinerary/generic_b', '通用 B'],
    ]);
  });

  it('returns unrecognised when neither band matches', () => {
    const exactMiss = fakeLayout('exact_miss', { match: false });
    const genericMiss = fakeLayout('generic_miss', { match: false, band: 'generic' });

    expect(dispatch(DOC, [exactMiss, genericMiss])).toMatchObject({ outcome: 'unrecognised', reason: 'no_layout' });
  });
});
