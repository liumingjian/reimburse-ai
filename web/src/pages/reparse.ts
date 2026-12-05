import type { Material, PendingItem, TaskSnapshot } from '@baox/contract';

// Shared UI gate for per-material 「用 AI 重新识别」 (ADR-0044 / #484), reused by InventoryPage and PendingPage.
// Excludes snapshots where reparse is locked, uninventoried/excluded materials, rail tickets, and clean text-layer
// PDF VAT invoices (all fields fact_locked).
export function canReparseMaterial(
  snapshot: Pick<TaskSnapshot, 'allowedActions'>,
  material: Material | undefined,
): boolean {
  if (!snapshot.allowedActions.includes('reparse_material')) return false;
  if (!material || material.status === 'excluded' || material.status === 'uploaded') return false;
  if (material.kind === 'rail_ticket') return false;
  if (
    material.kind === 'vat_invoice' &&
    material.mediaType === 'pdf' &&
    material.fields.length > 0 &&
    material.fields.every((field) => field.editClass === 'fact_locked')
  ) {
    return false;
  }
  return true;
}

const ALWAYS_REPARSEABLE_ITEM_PREFIXES = [
  'validation_failure.',
  'parse_failed.',
  'unrecognised.',
  'missing_required.',
  'ambiguous_layout.',
  'category_city_missing.',
] as const;

const NON_REPARSEABLE_ITEM_PREFIXES = [
  'duplicate_invoice.',
  'cross_format_conflict.',
  'given_up.',
  'stay_screenshot_missing.',
] as const;

function isExcludeOnlyChoice(item: PendingItem): boolean {
  return item.kind === 'choice' && item.choices.length === 1 && item.choices[0]?.key === 'exclude';
}

// Parse-related items (`validation_failure`, `parse_failed`, `unrecognised`, `missing_required`, etc.) remain eligible
// for 「用 AI 重新识别」 even when their only choice is `exclude`; pure duplicate, given-up, empty-PDF/multi-page, and
// non-parse exclude-only items stay excluded.
export function isReparseablePendingItem(item: PendingItem): boolean {
  if (item.kind === 'given_up') return false;
  if (NON_REPARSEABLE_ITEM_PREFIXES.some((prefix) => item.itemId.startsWith(prefix))) return false;
  if (ALWAYS_REPARSEABLE_ITEM_PREFIXES.some((prefix) => item.itemId.startsWith(prefix))) return true;
  return !isExcludeOnlyChoice(item);
}
