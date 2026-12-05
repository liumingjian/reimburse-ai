import type { ParseDoc } from './doc';
import type { ParseOutcome, Recognised } from './dispatch';
import type { LlmModality } from './llm-config';

// Single-material L1 → L2 escalation triggers and modality routing (ADR-0044).
// Escalation depends solely on the single material's ParseDoc and L1 outcome — never on paired invoices or task context.

export type EscalationReason = 'unrecognised' | 'missing_required' | 'validation_failed' | 'low_ocr_confidence';

// Key fields whose backing OCR observation score must reach >= 0.90 on photos / scanned PDFs to stay L1-only.
// Includes all 7 ADR-0044 core fields plus payment/invoice/itinerary key fields used by #483.
export const KEY_OCR_FIELDS: ReadonlySet<string> = new Set([
  'checkIn',
  'checkOut',
  'folioTotal',
  'totalAmount',
  'travelDate',
  'invoiceCode',
  'invoiceNumber',
  'paidAmount',
  'amount',
  'payDate',
  'netAmount',
  'taxAmount',
  'issueDate',
  'itineraryTotal',
]);

export const OCR_ESCALATION_THRESHOLD = 0.9;

const SEGMENT_KEY_OCR_FIELD = /^segments\[\d+\]\.(?:date|amount)$/;

export function isKeyOcrField(key: string): boolean {
  return KEY_OCR_FIELDS.has(key) || SEGMENT_KEY_OCR_FIELD.test(key);
}

export function isPhotoOrScanned(doc: ParseDoc): boolean {
  return doc.mediaType === 'image' || doc.scanned === true;
}

function hasLowOcrKeyField(doc: ParseDoc, l1: Recognised): boolean {
  if (!isPhotoOrScanned(doc)) return false;
  const scoreById = new Map<string, number>();
  for (const obs of doc.observations) {
    if (obs.score !== undefined) scoreById.set(obs.id, obs.score);
  }
  if (scoreById.size === 0) return false;
  for (const candidate of l1.candidates) {
    if (!candidate.value || !isKeyOcrField(candidate.key)) continue;
    for (const ref of candidate.refs) {
      for (const id of ref.observationIds) {
        const score = scoreById.get(id);
        if (score !== undefined && score < OCR_ESCALATION_THRESHOLD) return true;
      }
    }
  }
  return false;
}

export function shouldEscalate(doc: ParseDoc, l1: ParseOutcome): EscalationReason | null {
  if (l1.outcome === 'unrecognised') {
    return l1.reason === 'unreadable_document' ? null : 'unrecognised';
  }
  if (l1.outcome !== 'recognised') return null;

  // Hard classification/repair boundary (ADR-0044): L2 never handles rail_ticket, and never repairs clean text-layer
  // vat_invoice (photo/scanned vat_invoice repair is gated separately by handler registration in #483).
  if (l1.kind === 'rail_ticket') return null;
  if (l1.kind === 'vat_invoice' && !isPhotoOrScanned(doc)) return null;

  if (l1.missing.length > 0) return 'missing_required';
  if (l1.findings.some((f) => f.kind === 'validation')) return 'validation_failed';
  if (hasLowOcrKeyField(doc, l1)) return 'low_ocr_confidence';
  return null;
}

// Clean text-layer PDFs go to the fast text model; photos, scanned PDFs, and empty-text PDFs go to the vision model.
export function modalityOf(doc: ParseDoc): LlmModality {
  return doc.mediaType === 'pdf' && !doc.scanned && doc.observations.length > 0 ? 'text' : 'vision';
}
