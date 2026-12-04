import type { MaterialKind } from '@baox/contract';
import type { ParseDoc } from './doc';
import { layoutId, type Candidate, type Finding, type Layout } from './layout';
import { cluesOf, type Clues } from './clues';
import { SLOTS } from './slots';

// Hard-anchor dispatch in two explicit priority bands (ADR-0017, amended by ADR-0044): exact layouts run first
// (exactly one parses; several → ambiguous); generic rule parsers run only when zero exact layouts match (several →
// ambiguous); none in either band → unrecognised. Within a band, first match never wins.
//
// The parser outcome is `recognised | unrecognised | failed{retryable}`; `ambiguous` is the dispatch result for
// several matches. Outcomes are stored as JSON facts (`parse_result.detail`), so keep them plain data.

export type Recognised = {
  outcome: 'recognised';
  kind: MaterialKind;
  layout: string;
  parserVersion: string;
  kindLabel: string;
  candidates: Candidate[];
  findings: Finding[];
  // Required slots of the kind that no candidate fills: `missing_required`.
  missing: string[];
  // True when parsed from OCR observations (photo or scanned image-only PDF); face facts stay `fact_correctable`.
  ocrBacked?: boolean;
  // Recognition tier that produced this outcome (ADR-0044); absent means deterministic L1.
  tier?: 'l1' | 'l2';
  // True when deterministic L1 would escalate on Trigger #4 (key OCR score < 0.90) even if L2 is off/degraded.
  l1LowOcr?: boolean;
  // True when L2 模型兜底 was actually invoked for this material (even if it degraded back to L1).
  l2Attempted?: boolean;
};
// `clues`: the amounts and dates of a document no layout claims (`clues.ts`); outcomes stored before #341 lack them.
export type Unrecognised = {
  outcome: 'unrecognised';
  reason: 'no_layout' | 'unreadable_document';
  clues?: Clues;
  ocrBacked?: boolean;
  l2Attempted?: boolean;
};
// Each matching layout's parse is kept, so answering the ambiguity with a layout (#187) resolves the material without
// parsing again. Outcomes stored before #187 lack it; choosing a layout for them then needs a new inventory run.
export type Ambiguous = { outcome: 'ambiguous'; layouts: { id: string; label: string; recognised?: Recognised }[] };
// `retryable`: a re-run may succeed (worker crash, OCR runtime failure); otherwise the material itself is the problem.
export type Failed = { outcome: 'failed'; retryable: boolean; reason: string };
export type ParseOutcome = Recognised | Unrecognised | Ambiguous | Failed;

function resolveBand(doc: ParseDoc, band: readonly Layout[]): ParseOutcome | null {
  const matches = band.filter((layout) => layout.recognise(doc));
  const [layout] = matches;
  if (!layout) return null;
  if (matches.length > 1) {
    return {
      outcome: 'ambiguous',
      layouts: matches.map((match) => {
        try {
          return { id: layoutId(match), label: match.label, recognised: parseWith(match, doc) };
        } catch {
          return { id: layoutId(match), label: match.label };
        }
      }),
    };
  }
  return parseWith(layout, doc);
}

export function dispatch(doc: ParseDoc, layouts: readonly Layout[]): ParseOutcome {
  const exact = layouts.filter((layout) => (layout.band ?? 'exact') === 'exact');
  const generic = layouts.filter((layout) => layout.band === 'generic');
  return (
    resolveBand(doc, exact) ??
    resolveBand(doc, generic) ?? {
      outcome: 'unrecognised',
      reason: 'no_layout',
      clues: cluesOf(doc),
      ...(doc.mediaType === 'image' || doc.scanned ? { ocrBacked: true } : {}),
    }
  );
}

function parseWith(layout: Layout, doc: ParseDoc): Recognised {
  const result = layout.parse(doc);
  const filled = new Set(result.candidates.filter((c) => c.value !== '').map((c) => c.key));
  return {
    outcome: 'recognised',
    kind: layout.kind,
    layout: layout.name,
    parserVersion: layout.version,
    kindLabel: result.kindLabel,
    candidates: result.candidates,
    findings: result.findings,
    missing: SLOTS[layout.kind].filter((slot) => slot.required && !filled.has(slot.key)).map((slot) => slot.key),
    ...(doc.mediaType === 'image' || doc.scanned ? { ocrBacked: true } : {}),
  };
}
