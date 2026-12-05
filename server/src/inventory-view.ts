import { DINING_INVOICE_FIELD, DINING_INVOICE_KEY, type DiningAssignment, DINING_COPY, DINING_ITEM_CODES, MANUAL_FILL_CHOICE, MANUAL_KIND_KEY, MATERIAL_KINDS, manualKindOf, PAYMENT_COPY, PENDING_CHOICE_KEY, PHOTO_RETAKE_COPY, fieldAnswer, isAllocationAnswer, isModelSource, type ExpenseEvent, type FieldCandidate, type Inventory, type Line, type LineReviewField, type LineReviewFieldKey, type Material, type MaterialKind, type PendingAnswer, type PendingField, type PendingItem, type PendingManualKind, type ReviewFieldReason } from '@baox/contract';
import { erpInvoiceTypeOf, ERP_INVOICE_TYPES, type ResolvedErpInvoiceType } from '@baox/erp-executor/invoice-type';
import type { ParseOutcome, Recognised } from './parse/dispatch';
import { planTransport, type PlannedLine } from './allocation';
import { factsOf, isDerivedSource } from './parse/facts';
import { pairHotelStays } from './hotel-stay';
import { deriveDiningEvidence, diningProblem } from './dining-evidence';
import { KINDS, type EventDraft } from './kind-policy';
import { slotCents } from './money-date';
import { CATEGORIES, fieldLabel, isDiningVatItem, slotOf, type Slot, type SlotFormat } from './parse/slots';
import { HOTEL_STAY_FINDING_CODES, hotelFolioStayFindings, isVatAmountConserved } from './parse/validators';
import { chosen, EXCLUDE, givenUpOf, settle, type AnswerCheck, type Answerable, type StoredAnswers } from './pending/answers';
import { missingReference } from './pending/missing-reference';
import { editAddress, editedValue, type Editable } from './pending/edits';
import { COMPANY_RULES, deriveCategory, type CompanyRules } from './rules/company-rules';
import { proposeFolio, type FolioProposal, type ProposalStay } from './folio-proposal';
import { checkPayments, type LabelledStay } from './stay-payments';
import { adoptedStayDates, checkStayTrios, stayVoucherIds, type ScreenshotGroup, type StayTrio, type TrioVoucher } from './stay-trio';

// The pure projection of one inventory run: uploaded materials, their parser outcomes and the stored answers in; the
// materials view, derived 待确认项 (pending items), expense events, candidate lines and inventory counts out. Nothing
// here is stored. Pending items are derived per run with stable ids `<code>.<materialId>[.<key>]`, which is the
// answer key `(kind, materialId, field|segment)`: a re-derived item meets its earlier answer (ADR-0014).
//
// Item codes: unrecognised (with 手工补填, manual fill, in one step), ambiguous_layout, parse_failed,
// validation_failure, missing_required, duplicate_invoice (重复发票 inside the task),
// dining_receipt_missing (#359), dining_invoice_missing (#361), dining_amount_mismatch (#362); category_city_missing (#188), stay_invoice_missing / stay_folio_missing / stay_screenshot_missing (the 住宿 trio,
// #213, `stay-trio.ts`); allocation, itinerary_ambiguous and given_up come from #184's transport plan
// (`allocation.ts`), answered generically (`pending/answers.ts`).

export type ViewMaterial = {
  materialId: string;
  batchId: string;
  fileName: string;
  relativePath: string;
  contentHash: string;
  size: number;
  mediaType: 'pdf' | 'image';
  excluded: boolean;
  // Upload time: orders claims on an invoice identity (the earlier upload holds it).
  uploadedAt: string;
  // Global upload order (material rowid): breaks ties between uploads in the same second.
  uploadSeq: number;
};

// `results` is null when the current version has not been inventoried (before start-inventory, or after reopen-upload).
export type RunResults = { outcomes: ReadonlyMap<string, ParseOutcome>; startedAt: string; finishedAt: string | null } | null;

// A material's hold on an invoice identity: what 发票占用 (occupancy) compares across tasks.
export type Claim = { key: string; materialId: string; fileName: string; at: string; seq: number };

export type InventoryView = {
  materials: Material[];
  pendingItems: PendingItem[];
  events: ExpenseEvent[];
  lines: Line[];
  // Where the run stands; the snapshot's `inventory` section is worded from it (`task-snapshot/inventory.ts`).
  progress: RunProgress;
  // Included materials of the run still waiting for a parser outcome; > 0 means the job is running.
  waiting: number;
  openPendingItems: number;
  // Every derived item by id, with the check its answer must pass (`answer-pending`).
  answerables: ReadonlyMap<string, Answerable>;
  // Every editable field by edit address `edit.<materialId>.<field>`.
  editables: ReadonlyMap<string, Editable>;
  claims: Claim[];
  // The 住宿 trio of every stay, once the run has finished (`stay-trio.ts`); the print stage reads recorded absences here.
  trios: StayTrio[];
};

// The run's progress: not started, parsing (included materials still waiting, per medium), or done. Materials merged
// into a variant are not in `materials` and are not counted anywhere. `ungroupedMaterialIds`: once done, the materials
// no expense event groups that need a look (excluded, pending, or not a primary voucher).
export type RunProgress = {
  status: Inventory['status'];
  waitingBy: { pdf: number; image: number };
  // An included image is among the materials, so the photo phase is shown.
  hasImages: boolean;
  finishedAt: string | null;
  ungroupedMaterialIds: string[];
};

// The task's 常驻城市 and pinned company rules: categories are derived from them (ADR-0006).
export type CategoryContext = { homeCity: string; rules: CompanyRules };

export const INVENTORY_COPY = {
  uploaded: '待盘点',
  unrecognised: '未识别版式',
  ambiguous: '多个版式同时匹配',
  failed: '识别失败',
  excludedCheck: '已排除：不参与盘点，也不进入材料包',
  referenceCheck: '作为参考材料，不形成明细',
  manualCheck: '手工补填',
} as const;

// An unrecognised image proposed as a 住宿 invoice's folio (`folio-proposal.ts`): the choice that confirms it.
const FOLIO_CHOICE = 'folio:';
const FOLIO_PROPOSAL_COPY = {
  why: (p: FolioProposal) =>
    `没有任何版式匹配这份材料，但图里有「${p.fileName}」的价税合计 ${p.folioTotal}，日期也对得上，可能是它的酒店结账单。确认后按入住 ${p.checkIn}、离店 ${p.checkOut}、消费合计 ${p.folioTotal} 记为它的结账单；对不上就手工补填。`,
  confirm: (fileName: string) => `是「${fileName}」的结账单`,
  check: '按发票确认',
} as const;

const REPLACE_HINT = '换原件请在上传页追加材料后重新盘点。';
const REFERENCE = 'reference';
const CITY_MISSING_CHECK = '取不到费用发生城市';
// A recognised material missing a required slot said nothing in the 校验 column, which rendered as 无; it now names the
// slots it could not read.
const MISSING_REQUIRED_CHECK = '缺少必填字段：';

// Titles of validation findings that are not about amounts (the default title is 金额核对不通过). A code may carry
// what it is about after a dot (`segment_field_unreadable.2.amount`) so that the message can name the leg and the
// field; the title, and the 待确认项 raised, are keyed on the part before the dot.
const VALIDATION_TITLES: Readonly<Record<string, string>> = {
  segment_rows_incomplete: '逐段明细没有完整读到',
  segment_index_unexpected: '逐段明细的序号不对',
  segment_field_unreadable: '逐段明细没有完整读到',
  segment_year_undecided: '逐段明细的上车日期定不了年份',
  route_incomplete: '行程路线没有完整读到',
  dates_reversed: '入住和离店日期颠倒',
  nights_mismatch: '入住晚数与日期对不上',
};
const validationTitle = (code: string) => VALIDATION_TITLES[code.split('.')[0] ?? code] ?? '金额核对不通过';

// Line-level edits only change presentation wording. ERP invoice type is settled as a pending item below.
const DESCRIPTION = 'description';

type Values = Record<string, string>;
type Resolved = Omit<Recognised, 'outcome' | 'layout' | 'parserVersion'> & { layout: string | null; parserVersion: string | null };
type ResolvedLineDraft = EventDraft & { invoiceType: string; invoiceTypeSource: string };

type Worked = {
  m: ViewMaterial;
  items: PendingItem[];
  resolved: Resolved | null;
  reference: boolean;
  values: Values;
  sources: ReadonlyMap<string, string>;
  fields: FieldCandidate[];
  notes: string[];
  kindLabel: string;
};

function choice(itemId: string, materialId: string, title: string, why: string, choices: PendingItem['choices']): PendingItem {
  return { itemId, materialId, title, why, kind: 'choice', resolver: '要你处理', fields: [], choices, allocation: null, screenshotGroup: null, manualKinds: [], status: 'open', answer: null };
}

function form(itemId: string, materialId: string, title: string, why: string, fields: PendingField[]): PendingItem {
  return { itemId, materialId, title, why, kind: 'form', resolver: '要你处理', fields, choices: [], allocation: null, screenshotGroup: null, manualKinds: [], status: 'open', answer: null };
}

const pendingField = (slot: Slot): PendingField => ({ key: slot.key, label: slot.label, placeholder: '', required: slot.required, format: slot.format });

const nonEmpty = (values: Readonly<Record<string, string>>): Values => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));

const isOpen = (item: PendingItem) => item.status === 'open';

const pairKey = (left: string, right: string) => [left, right].sort().join(':');

function invoiceIdentity(w: Worked): string | null {
  return w.resolved && !w.reference ? KINDS[w.resolved.kind].identity?.(w.values) ?? null : null;
}

// A variant must carry every required face fact before it can stand in for another original. Optional facts may be
// absent on one rendition, but any fact both renditions read must agree.
function hasCompleteInvoiceContents(w: Worked): boolean {
  if (!w.resolved || w.reference || w.items.some(isOpen)) return false;
  return KINDS[w.resolved.kind].slots.filter((slot) => slot.required).every((slot) => (w.values[slot.key] ?? '') !== '');
}

function invoiceContentsAgree(left: Worked, right: Worked): boolean {
  if (!left.resolved || !right.resolved || left.resolved.kind !== right.resolved.kind) return false;
  if (!hasCompleteInvoiceContents(left) || !hasCompleteInvoiceContents(right)) return false;
  const keys = new Set([...Object.keys(left.values), ...Object.keys(right.values)]);
  for (const key of keys) {
    const leftValue = left.values[key];
    const rightValue = right.values[key];
    if (leftValue !== undefined && rightValue !== undefined && leftValue !== rightValue) return false;
  }
  return true;
}

type VariantPlan = { included: Worked[]; mergedMaterialIds: ReadonlySet<string>; variantsByCanonical: ReadonlyMap<string, Worked[]>; crossFormatConflicts: ReadonlySet<string> };

function planInvoiceVariants(worked: readonly Worked[], answers: StoredAnswers, answerables: Map<string, Answerable>): VariantPlan {
  const byIdentity = new Map<string, Worked[]>();
  for (const w of worked) {
    const key = invoiceIdentity(w);
    if (!key) continue;
    const group = byIdentity.get(key);
    if (group) group.push(w);
    else byIdentity.set(key, [w]);
  }

  const merged = new Set<string>();
  const variantsByCanonical = new Map<string, Worked[]>();
  const crossFormatConflicts = new Set<string>();
  const addConflict = (target: Worked, other: Worked, identity: string) => {
    const pair = pairKey(target.m.materialId, other.m.materialId);
    if (crossFormatConflicts.has(pair)) return;
    crossFormatConflicts.add(pair);
    const contentRead = hasCompleteInvoiceContents(target) && hasCompleteInvoiceContents(other);
    const title = contentRead ? '票面内容不一致' : '票面内容无法确认一致';
    const why = contentRead
      ? `两份材料的发票身份相同（${identity}），但票面内容不一致。系统没有把它们合并，请对照原件后排除其中一份；${REPLACE_HINT}`
      : `两份材料的发票身份相同（${identity}），但至少一份没有完整读到票面内容。系统没有把它们合并，请补齐或对照原件后排除其中一份；${REPLACE_HINT}`;
    for (const [current, counterpart] of [
      [target, other],
      [other, target],
    ] as const) {
      const item = settle(choice(`cross_format_conflict.${current.m.materialId}.${counterpart.m.materialId}`, current.m.materialId, `「${current.m.fileName}」与「${counterpart.m.fileName}」${title}`, why, [EXCLUDE]), answers);
      answerables.set(item.itemId, { item });
      current.items.push(item);
      current.notes.push(title);
    }
  };

  for (const [identity, group] of byIdentity) {
    const ordered = [...group].sort((left, right) => left.m.uploadSeq - right.m.uploadSeq);
    const pdfs = ordered.filter((w) => w.m.mediaType === 'pdf');
    const images = ordered.filter((w) => w.m.mediaType === 'image');
    const unmatched: Worked[] = [];
    for (const image of images) {
      const canonical = pdfs.find((pdf) => invoiceContentsAgree(pdf, image));
      if (canonical) {
        merged.add(image.m.materialId);
        const variants = variantsByCanonical.get(canonical.m.materialId);
        if (variants) variants.push(image);
        else variantsByCanonical.set(canonical.m.materialId, [image]);
      } else {
        unmatched.push(image);
      }
    }
    for (const image of unmatched) if (pdfs[0]) addConflict(image, pdfs[0], identity);
  }

  return { included: worked.filter((w) => !merged.has(w.m.materialId)), mergedMaterialIds: merged, variantsByCanonical, crossFormatConflicts };
}

function variantView(w: Worked): Material['variants'][number] {
  const { m } = w;
  return { materialId: m.materialId, fileName: m.fileName, relativePath: m.relativePath, contentHash: m.contentHash, size: m.size, mediaType: m.mediaType, originalUrl: null, previewUrl: null };
}

// Per invoice materialId, the per-leg totals stored on its `allocation.<materialId>` item. `allocate` (allocation.ts)
// adopts them only when they conserve to the cent — the same `conservingLegs` rule `judgeAnswer` applies on submit.
function allocationAnswers(answers: StoredAnswers): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [itemId, answer] of answers) {
    if (itemId.startsWith('allocation.') && isAllocationAnswer(answer) && 'amounts' in answer) found.set(itemId.slice('allocation.'.length), answer.amounts.map((amount) => amount.trim()));
  }
  return found;
}

const MANUAL_FORMS: PendingManualKind[] = MATERIAL_KINDS.filter((kind) => KINDS[kind].slots.length > 0).map((kind) => ({ kind, label: KINDS[kind].label, fields: KINDS[kind].slots.map(pendingField) }));

// The kind and the values of a 手工补填 answer (empty values dropped), else null.
function manualFilled(answer: PendingAnswer): { kind: MaterialKind; values: Values; how: string } | null {
  const { [PENDING_CHOICE_KEY]: choice, [MANUAL_KIND_KEY]: kind, ...values } = fieldAnswer(answer);
  const form = manualKindOf({ manualKinds: MANUAL_FORMS }, { [MANUAL_KIND_KEY]: kind ?? '' });
  return choice === MANUAL_FILL_CHOICE && form ? { kind: form.kind, values: nonEmpty(Object.fromEntries(form.fields.map((field) => [field.key, values[field.key] ?? '']))), how: INVENTORY_COPY.manualCheck } : null;
}

// Before #342, 手工补填 took three answers: 手工补填 here, the kind (`manual_kind.<id>`, `kind:<kind>`), then the form
// (`manual_fill.<id>`). A material answered that way reads as the one answer the three stand for.
function withLegacyManual(answers: StoredAnswers, id: string): StoredAnswers {
  const itemId = `unrecognised.${id}`;
  const first = fieldAnswer(answers.get(itemId) ?? null);
  const kind = fieldAnswer(answers.get(`manual_kind.${id}`) ?? null)[PENDING_CHOICE_KEY];
  const form = answers.get(`manual_fill.${id}`);
  if (first[PENDING_CHOICE_KEY] !== MANUAL_FILL_CHOICE || first[MANUAL_KIND_KEY] || !kind?.startsWith('kind:') || !form) return answers;
  return new Map(answers).set(itemId, { ...fieldAnswer(form), [PENDING_CHOICE_KEY]: MANUAL_FILL_CHOICE, [MANUAL_KIND_KEY]: kind.slice('kind:'.length) });
}

// The 住宿 invoices no folio pairs with yet, by amount as `pairHotelStays` pairs them.
function folioless(worked: readonly Worked[]): ProposalStay[] {
  const folioTotals = new Set(worked.flatMap((w) => (w.resolved?.kind === 'hotel_folio' && w.values['folioTotal'] ? [w.values['folioTotal']] : [])));
  return worked.flatMap((w) => {
    const { totalAmount, issueDate } = w.values;
    if (w.resolved?.kind !== 'vat_invoice' || w.reference || !totalAmount || !issueDate || folioTotals.has(totalAmount)) return [];
    if (KINDS.vat_invoice.event(w.values)?.category.code !== CATEGORIES.accommodation.code) return [];
    return [{ invoiceId: w.m.materialId, fileName: w.m.fileName, totalAmount, issueDate }];
  });
}

// Derives one material's items, settling each against the stored answers as it goes: a later item exists only once the
// earlier one is answered.
// `stays`: the 住宿 invoices an unrecognised image may be proposed as the folio of (`folio-proposal.ts`).
function work(m: ViewMaterial, outcome: ParseOutcome, stored: StoredAnswers, answerables: Map<string, Answerable>, editables: Map<string, Editable>, stays: readonly ProposalStay[] = []): Worked {
  const id = m.materialId;
  const answers = withLegacyManual(stored, id);
  const name = m.fileName;
  const w: Worked = { m, items: [], resolved: null, reference: false, values: {}, sources: new Map(), fields: [], notes: [], kindLabel: INVENTORY_COPY.unrecognised };
  const add = (item: PendingItem, check?: AnswerCheck): PendingItem => {
    const settled = settle(item, answers, check);
    answerables.set(item.itemId, check ? { item: settled, check } : { item: settled });
    w.items.push(settled);
    return settled;
  };

  switch (outcome.outcome) {
    case 'unrecognised': {
      const unreadable = outcome.reason === 'unreadable_document';
      const photoOrScan = m.mediaType === 'image' || outcome.ocrBacked === true;
      w.notes.push(unreadable ? '读不出文件内容' : '没有匹配的版式');
      const proposal = m.mediaType === 'image' && outcome.clues ? proposeFolio(outcome.clues, stays) : null;
      const why = unreadable
        ? photoOrScan
          ? `这份图片读不出内容。${PHOTO_RETAKE_COPY.unrecognised}`
          : '这份文件读不出内容。'
        : proposal
          ? FOLIO_PROPOSAL_COPY.why(proposal)
          : photoOrScan
            ? PHOTO_RETAKE_COPY.unrecognised
            : '没有任何版式匹配这份材料。';
      const first = add(
        {
          ...choice(`unrecognised.${id}`, id, `认不出「${name}」`, why, [
            ...(proposal ? [{ key: `${FOLIO_CHOICE}${proposal.invoiceId}`, label: FOLIO_PROPOSAL_COPY.confirm(proposal.fileName) }] : []),
            EXCLUDE,
            { key: REFERENCE, label: '作为参考材料' },
            { key: MANUAL_FILL_CHOICE, label: '手工补填' },
          ]),
          manualKinds: MANUAL_FORMS,
          ...(photoOrScan ? { retakeSuggested: true as const } : {}),
        },
        (answer) => {
          const filled = manualFilled(answer);
          return filled ? (KINDS[filled.kind].check?.(filled.values) ?? null) : null;
        },
      );
      if (chosen(first) === REFERENCE) w.reference = true;
      const confirmed = proposal && chosen(first) === `${FOLIO_CHOICE}${proposal.invoiceId}`;
      const filled = confirmed
        ? { kind: 'hotel_folio' as const, values: { checkIn: proposal.checkIn, checkOut: proposal.checkOut, folioTotal: proposal.folioTotal }, how: FOLIO_PROPOSAL_COPY.check }
        : first.status === 'resolved' && first.answer
          ? manualFilled(first.answer)
          : null;
      if (filled) {
        w.resolved = {
          kind: filled.kind,
          layout: null,
          parserVersion: null,
          kindLabel: `${KINDS[filled.kind].label}（${filled.how}）`,
          candidates: Object.entries(filled.values).map(([key, value]) => ({ key, value, source: 'user', parserVersion: '', evidence: 'explicit', refs: [] })),
          findings: [],
          missing: [],
        };
        w.notes.splice(0, w.notes.length, filled.how);
      }
      break;
    }
    case 'ambiguous': {
      w.kindLabel = INVENTORY_COPY.ambiguous;
      w.notes.push('同时匹配多个版式');
      const layoutOf = (key: string | undefined) => (key?.startsWith('layout:') ? outcome.layouts.find((layout) => layout.id === key.slice('layout:'.length)) : undefined);
      const first = add(
        choice(
          `ambiguous_layout.${id}`,
          id,
          `「${name}」同时匹配多个版式`,
          `同时匹配：${outcome.layouts.map((layout) => layout.label).join('、')}。系统不会替你挑一个，请选定版式或排除这份材料。`,
          [...outcome.layouts.map((layout) => ({ key: `layout:${layout.id}`, label: layout.label })), EXCLUDE],
        ),
        (answer) => {
          const key = fieldAnswer(answer)['choice'];
          return key?.startsWith('layout:') && !layoutOf(key)?.recognised ? '这次盘点没有保留这个版式的读取结果，请重新盘点后再选。' : null;
        },
      );
      const picked = layoutOf(chosen(first))?.recognised;
      if (picked) {
        w.resolved = picked;
        w.notes.length = 0;
      }
      break;
    }
    case 'failed':
      w.kindLabel = INVENTORY_COPY.failed;
      // A retryable read error is worth another run, but this item cannot start one: the only choice it offers is
      // exclude. Name the path that does work (reopen upload, then start 材料盘点 again) instead of promising a retry
      // that is not on offer here.
      w.notes.push(outcome.retryable ? '读取出错，重新打开上传后可以再盘点一次' : '读取出错');
      add(
        choice(
          `parse_failed.${id}`,
          id,
          `「${name}」识别失败`,
          outcome.retryable
            ? '读取这份材料时出错。要再试一次，请回到上传页「重新打开上传」，然后重新开始材料盘点；也可以在这里排除它。'
            : '这份材料读取出错。',
          [EXCLUDE],
        ),
      );
      break;
    case 'recognised':
      w.resolved = outcome;
      break;
  }
  if (w.resolved) recognisedItems(w, w.resolved, answers, add, editables);
  return w;
}

const SEGMENT_EDIT_FIELDS: readonly { field: string; format: SlotFormat }[] = [
  { field: 'date', format: 'date' },
  { field: 'city', format: 'text' },
  { field: 'origin', format: 'text' },
  { field: 'destination', format: 'text' },
  { field: 'amount', format: 'money' },
  { field: 'carrier', format: 'text' },
  { field: 'carType', format: 'text' },
];

function recognisedItems(w: Worked, resolved: Resolved, answers: StoredAnswers, add: (item: PendingItem, check?: AnswerCheck) => PendingItem, editables: Map<string, Editable>) {
  const { m } = w;
  const id = m.materialId;
  const spec = KINDS[resolved.kind];
  w.kindLabel = resolved.kindLabel;
  // Which candidate is the read value is recognition's call (`factsOf`); from here on `sourceOf` only records edits.
  const facts = factsOf(resolved);
  const values: Values = facts.values;
  const sourceOf = new Map(Object.entries(facts.sources));
  // A face fact from a PDF text layer or QR is locked; OCR (photos and scanned PDFs), L2 model fallback (`model:*`,
  // even on a PDF text layer, ADR-0044), manual values and gaps are correctable. A value a layout derives from other
  // face facts is a reading, not printed: correctable.
  const classOf = (key: string) =>
    values[key] === undefined ||
    sourceOf.get(key) === 'user' ||
    m.mediaType === 'image' ||
    resolved.ocrBacked === true ||
    isModelSource(sourceOf.get(key) ?? '') ||
    isDerivedSource(sourceOf.get(key) ?? '')
      ? 'fact_correctable'
      : 'fact_locked';
  const withValue = (key: string, value: string) => spec.check?.({ ...values, [key]: value }) ?? null;

  // Slot edits: corrections of correctable facts become `user` values before anything is checked or derived.
  for (const slot of spec.slots) {
    const editable: Editable = { address: editAddress(id, slot.key), materialId: id, field: slot.key, label: slot.label, editClass: classOf(slot.key), format: slot.format, allowed: null, check: (value) => withValue(slot.key, value) };
    editables.set(editable.address, editable);
    const edited = editedValue(editable, answers.get(editable.address));
    if (edited !== null) {
      values[slot.key] = edited;
      sourceOf.set(slot.key, 'user');
    }
  }

  // Ride itinerary per-leg edits (`segments[i].{date,city,origin,destination,amount,carrier,carType}`).
  if (resolved.kind === 'ride_itinerary') {
    for (let i = 0; Object.keys(values).some((k) => k.startsWith(`segments[${i}].`)); i += 1) {
      for (const { field, format } of SEGMENT_EDIT_FIELDS) {
        const key = `segments[${i}].${field}`;
        const editable: Editable = {
          address: editAddress(id, key),
          materialId: id,
          field: key,
          label: fieldLabel(resolved.kind, key),
          editClass: classOf(key),
          format,
          allowed: null,
          check: (value) => withValue(key, value),
        };
        editables.set(editable.address, editable);
        const edited = editedValue(editable, answers.get(editable.address));
        if (edited !== null) {
          values[key] = edited;
          sourceOf.set(key, 'user');
        }
      }
    }
  }

  // Gaps of a recognised material use the manual-fill form with just the missing slots. Settled before dynamic
  // post-edit checks so newly filled values participate immediately in stay-date / conservation validation.
  const photoOrScan = m.mediaType === 'image' || resolved.ocrBacked === true;
  const missing = resolved.missing.filter((key) => values[key] === undefined);
  if (missing.length > 0) {
    const slots = missing.map((key) => slotOf(resolved.kind, key) ?? { key, label: key, required: true, format: 'text' as const });
    const missingWhy = photoOrScan ? PHOTO_RETAKE_COPY.missingRequired : '版式认出了这份材料，但有必填字段没读到，请对照原件补填。';
    const missingItem: PendingItem = {
      ...form(`missing_required.${id}`, id, `「${m.fileName}」缺少字段`, missingWhy, slots.map((slot) => ({ ...pendingField(slot), required: true }))),
      ...(photoOrScan ? { retakeSuggested: true as const } : {}),
    };
    const filled = add(
      missingItem,
      (answer) => spec.check?.({ ...values, ...nonEmpty(fieldAnswer(answer)) }) ?? null,
    );
    if (filled.status === 'resolved') {
      for (const [key, value] of Object.entries(nonEmpty(fieldAnswer(filled.answer)))) {
        values[key] = value;
        sourceOf.set(key, 'user');
      }
      // Filled in: the gap is gone, so it is no longer what the 校验 column has to say.
    } else {
      w.notes.push(`${MISSING_REQUIRED_CHECK}${slots.map((slot) => slot.label).join('、')}`);
    }
  }

  // One blocker per material and cause. A per-leg refusal reports itself in its own message — an itinerary with a gap
  // in the middle refuses every leg after it — but each of those messages would otherwise become its own 待确认项 with
  // the same title and the same single action (排除), and 待确认项 is what the user is asked to work through. Every
  // message is still kept as a note.
  // For `hotel_folio`, stay checks (`dates_reversed`, `nights_mismatch`, `same_day_stay`) are always re-evaluated
  // dynamically against the post-edit resolved values so editing dates into conflict with parsed `nights` immediately
  // raises blocking `nights_mismatch` without deadlocking single-field fixes.
  const correctableSource =
    resolved.tier === 'l2' ||
    photoOrScan ||
    resolved.candidates.some((c) => isModelSource(c.source));
  const findingResolvedByEdit = (code: string): boolean => {
    if (code === 'total_not_conserved') {
      return (
        (sourceOf.get('netAmount') === 'user' || sourceOf.get('taxAmount') === 'user' || sourceOf.get('totalAmount') === 'user') &&
        isVatAmountConserved(values)
      );
    }
    if (code === 'invalid_date') {
      const dateKey = resolved.kind === 'vat_invoice' ? 'issueDate' : 'travelDate';
      return sourceOf.get(dateKey) === 'user' && Boolean(values[dateKey]);
    }
    if (code === 'invalid_invoice_code') {
      return sourceOf.get('invoiceCode') === 'user' && Boolean(values['invoiceCode']) && (spec.check?.(values) ?? null) === null;
    }
    if (code === 'invalid_invoice_number') {
      return sourceOf.get('invoiceNumber') === 'user' && Boolean(values['invoiceNumber']) && (spec.check?.(values) ?? null) === null;
    }
    if (code === 'invalid_amount') {
      return sourceOf.get('totalAmount') === 'user' && (slotCents(values['totalAmount']) ?? 0) > 0;
    }
    return false;
  };
  const stayFieldEdited =
    resolved.kind === 'hotel_folio' &&
    (sourceOf.get('checkIn') === 'user' || sourceOf.get('checkOut') === 'user' || sourceOf.get('nights') === 'user');
  const effectiveFindings = stayFieldEdited
    ? [...resolved.findings.filter((f) => !HOTEL_STAY_FINDING_CODES.has(f.code)), ...hotelFolioStayFindings(values)]
    : resolved.findings;
  const raised = new Set<string>();
  for (const finding of effectiveFindings) {
    if (finding.kind === 'advisory') w.notes.push(finding.message);
    if (finding.kind === 'validation') {
      if (findingResolvedByEdit(finding.code)) continue;
      w.notes.push(finding.message);
      const cause = finding.code.split('.')[0] ?? finding.code;
      if (!raised.has(cause)) {
        raised.add(cause);
        const guidance = photoOrScan
          ? PHOTO_RETAKE_COPY.validationFailure
          : correctableSource
            ? `请对照原件纠正或排除这份材料。${REPLACE_HINT}`
            : `票面事实不能修改。${REPLACE_HINT}`;
        add({
          ...choice(`validation_failure.${id}.${cause}`, id, `「${m.fileName}」${validationTitle(cause)}`, `${finding.message}${guidance}`, [EXCLUDE]),
          ...(photoOrScan ? { retakeSuggested: true as const } : {}),
        });
      }
    }
  }

  w.values = values;
  w.sources = sourceOf;
  // Every source's candidates stay visible (text layer and QR side by side); a `user` value replaces the candidates of
  // its key, since it is what counts now.
  const label = (key: string) => fieldLabel(resolved.kind, key);
  const byUser = [...sourceOf].filter(([, source]) => source === 'user').map(([key]) => key);
  w.fields = [
    ...resolved.candidates
      .filter((c) => c.source !== 'user' && !byUser.includes(c.key))
      .map((c): FieldCandidate => ({ key: c.key, label: label(c.key), value: c.value, source: c.source, parserVersion: c.parserVersion, evidence: c.evidence, editClass: classOf(c.key) })),
    ...byUser.map((key): FieldCandidate => ({ key, label: label(key), value: values[key] ?? '', source: 'user', parserVersion: null, evidence: 'explicit', editClass: 'fact_correctable' })),
  ];
}

// `answers`: the latest stored answer per item id / edit address (#187), allocation answers included — they reach
// #184's per-leg split through `planTransport`. `screenshots`: the vouchers' 支付截图 groups (#331).
export function inventoryView(
  materials: readonly ViewMaterial[],
  results: RunResults,
  { homeCity, rules }: CategoryContext = { homeCity: '', rules: COMPANY_RULES },
  answers: StoredAnswers = new Map(),
  screenshots: ReadonlyMap<string, ScreenshotGroup> = new Map(),
): InventoryView {
  const answerables = new Map<string, Answerable>();
  const editables = new Map<string, Editable>();
  let waiting = 0;
  const waitingBy = { pdf: 0, image: 0 };

  // An unrecognised image is worked last, once the 住宿 invoices it may be the folio of are known, and put back in
  // upload order.
  const worked: Worked[] = [];
  const images: { at: number; m: ViewMaterial; outcome: ParseOutcome }[] = [];
  for (const m of materials) {
    if (m.excluded || !results) continue;
    const outcome = results.outcomes.get(m.materialId);
    if (!outcome) {
      waiting += 1;
      waitingBy[m.mediaType] += 1;
      continue;
    }
    if (outcome.outcome === 'unrecognised' && outcome.clues && m.mediaType === 'image') images.push({ at: worked.length + images.length, m, outcome });
    else worked.push(work(m, outcome, answers, answerables, editables));
  }
  const unpaired = folioless(worked);
  for (const { at, m, outcome } of images) worked.splice(at, 0, work(m, outcome, answers, answerables, editables, unpaired));

  const variantPlan = planInvoiceVariants(worked, answers, answerables);
  const includedWorked = variantPlan.included;

  // 重复发票 inside the task: the earlier upload holds the identity; each later one must go (exclusion), be replaced
  // (a new upload and run) or have its identity corrected (a correctable invoice number).
  const claims: Claim[] = [];
  const holder = new Map<string, Worked>();
  for (const w of includedWorked) {
    const key = invoiceIdentity(w);
    if (!key) continue;
    const first = holder.get(key);
    if (!first) {
      holder.set(key, w);
      // A later PDF can become the canonical display material for an earlier photo. It must not move the task's
      // occupancy claim forward: retain the earliest included variant's chronology while reporting the canonical PDF.
      const retained = [w, ...(variantPlan.variantsByCanonical.get(w.m.materialId) ?? [])]
        .sort((left, right) => left.m.uploadedAt.localeCompare(right.m.uploadedAt) || left.m.uploadSeq - right.m.uploadSeq)[0]!;
      claims.push({ key, materialId: w.m.materialId, fileName: w.m.fileName, at: retained.m.uploadedAt, seq: retained.m.uploadSeq });
      continue;
    }
    if (variantPlan.crossFormatConflicts.has(pairKey(first.m.materialId, w.m.materialId))) continue;
    const item = settle(
      choice(
        `duplicate_invoice.${w.m.materialId}`,
        w.m.materialId,
        `「${w.m.fileName}」与「${first.m.fileName}」是同一张发票`,
        `两份材料的发票身份相同（${key}）。同一张发票不能报两次：排除其中一份；${REPLACE_HINT}手工补填或照片读出的发票号码可以更正。`,
        [EXCLUDE],
      ),
      answers,
    );
    answerables.set(item.itemId, { item });
    w.items.push(item);
    w.notes.push('重复发票');
  }

  // A face 票种 and ERP 发票类型 are separate facts. Known face kinds map automatically; an unknown one creates the
  // single normal choice item that records the employee's confirmed ERP enum value.
  const invoiceTypes = new Map<string, ResolvedErpInvoiceType>();
  for (const w of includedWorked) {
    const spec = w.resolved ? KINDS[w.resolved.kind] : null;
    if (!spec || w.reference || spec.role !== 'primary_voucher' || w.items.some(isOpen)) continue;
    const faceType = spec.faceInvoiceType?.(w.values) ?? null;
    let resolution = erpInvoiceTypeOf(faceType);
    if (resolution.kind === 'choice_required') {
      const item = settle(
        choice(
          `erp_invoice_type.${w.m.materialId}`,
          w.m.materialId,
          `为「${w.m.fileName}」选择报销系统发票类型`,
          faceType
            ? `票面票种「${faceType}」不能确定报销系统发票类型。请按原件选择；这项选择不会改写票面票种。`
            : '没有读到票面票种，不能确定报销系统发票类型。请按原件选择；这项选择不会改写票面票种。',
          ERP_INVOICE_TYPES.map((value) => ({ key: value, label: value })),
        ),
        answers,
      );
      answerables.set(item.itemId, { item });
      w.items.push(item);
      resolution = erpInvoiceTypeOf(faceType, chosen(item));
      if (resolution.kind === 'choice_required') {
        w.notes.push('待选择报销系统发票类型');
        continue;
      }
    }
    invoiceTypes.set(w.m.materialId, resolution);
  }

  // Invoice ↔ itinerary pairing, per-leg lines and allocation items (#184), over the resolved included materials.
  const transport = planTransport(
    includedWorked.flatMap((w) =>
      w.resolved && !w.reference ? [{ materialId: w.m.materialId, fileName: w.m.fileName, kind: w.resolved.kind, layout: w.resolved.layout ?? '', kindLabel: w.resolved.kindLabel, values: w.values, ok: !w.items.some(isOpen) }] : [],
    ),
    allocationAnswers(answers),
    answers,
  );
  for (const w of includedWorked) {
    for (const item of transport.items.get(w.m.materialId) ?? []) {
      // Stored per-leg amounts were already offered to `allocate`; an allocation item still derived despite them stays
      // open. Only a give-up (or a choice) settles here, leaving its blocking given_up item.
      const stored = answers.get(item.itemId);
      const settled = item.kind === 'allocation' && stored && isAllocationAnswer(stored) && 'amounts' in stored ? item : settle(item, answers);
      answerables.set(item.itemId, { item: settled });
      w.items.push(settled);
      const givenUp = givenUpOf(settled);
      if (givenUp) {
        answerables.set(givenUp.itemId, { item: givenUp });
        w.items.push(givenUp);
      }
    }
    const note = transport.notes.get(w.m.materialId);
    if (note) w.notes.push(note);
  }

  const views = new Map<string, Material>();
  const drafts: ({ material: ViewMaterial } & Omit<PlannedLine, 'draft'> & { draft: ResolvedLineDraft })[] = [];
  const pendingItems: PendingItem[] = [];
  const folios: TrioVoucher[] = [];
  for (const w of includedWorked) {
    const { m, resolved } = w;
    const spec = resolved ? KINDS[resolved.kind] : null;
    const invoiceType = invoiceTypes.get(m.materialId);
    if (spec && invoiceType && !w.items.some(isOpen) && !w.reference && spec.role === 'primary_voucher') {
      // A paired ride-hailing invoice forms one line per itinerary leg (#184); any other voucher its kind's single event.
      const planned = transport.lines.get(m.materialId);
      const single = planned ? null : spec.event(w.values);
      const candidates: PlannedLine[] = planned ?? (single ? [{ draft: single, leg: null, referenceMaterialIds: [], evidenceNote: single.evidenceNote ?? null }] : []);
      const categorised = candidates.map((line) => ({ line, derived: deriveCategory(line.draft.category, line.draft.city ?? null, homeCity, rules) }));
      if (categorised.every(({ derived }) => 'category' in derived)) {
        for (const { line, derived } of categorised) {
          if (!('category' in derived)) continue;
          const draft = lineEdits(m.materialId, { ...line.draft, category: derived.category, invoiceType: invoiceType.invoiceType, invoiceTypeSource: invoiceType.invoiceTypeSource }, answers, editables);
          drafts.push({ material: m, ...line, draft });
        }
      } else {
        // Kernel category_city_missing: city transport is never put on the home city for want of its own city.
        const item = settle(
          choice(`category_city_missing.${m.materialId}`, m.materialId, `「${m.fileName}」取不到费用发生城市`, '市内交通要按费用发生城市与常驻城市比对，才能分出本地还是外地；这张发票上没有城市，不能拿常驻城市顶替。请在上传页追加它的行程单后重新盘点，或排除这份材料。', [EXCLUDE]),
          answers,
        );
        answerables.set(item.itemId, { item });
        w.items.push(item);
        w.notes.push(CITY_MISSING_CHECK);
      }
    }
    const open = w.items.some(isOpen);
    if (!open && !w.reference && resolved?.kind === 'hotel_folio') folios.push({ materialId: m.materialId, fileName: m.fileName, values: w.values });
    pendingItems.push(...w.items);
    const role = open ? 'pending' : w.reference ? 'reference' : spec ? spec.role : 'pending';
    views.set(m.materialId, {
      ...baseMaterial(m),
      kind: resolved?.kind ?? null,
      layout: resolved?.layout ?? null,
      kindLabel: w.kindLabel,
      categoryLabel: spec ? spec.categoryLabel(w.values) : null,
      role,
      status: open ? 'pending' : 'ok',
      checkText: (w.reference ? [...w.notes, INVENTORY_COPY.referenceCheck] : w.notes).join('；'),
      linkedMaterialIds: transport.links.get(m.materialId) ?? [],
      pendingItemIds: w.items.map((item) => item.itemId),
      fields: w.fields,
    });
  }

  const rank = ['local_city_transport', 'remote_city_transport', 'long_distance', 'accommodation', 'hospitality'];
  const ordered = [...drafts].sort((a, b) => rank.indexOf(a.draft.category.code) - rank.indexOf(b.draft.category.code));

  // The 住宿 invoices are the vouchers the print stage will compose as 住宿 pages, chosen by the same rule.
  const stayIds = stayVoucherIds(ordered.map(({ material, draft }) => ({ voucherMaterialId: material.materialId, category: draft.category })));
  const stayInvoices: TrioVoucher[] = includedWorked.flatMap((w) => (stayIds.has(w.m.materialId) ? [{ materialId: w.m.materialId, fileName: w.m.fileName, values: w.values }] : []));

  const workedById = new Map(includedWorked.map((w) => [w.m.materialId, w]));
  // Pairing: a hotel invoice and its folio form one stay (`hotel-stay.ts`).
  const stays = new Map(pairHotelStays(stayInvoices, folios).map((stay) => [stay.invoiceId, stay]));
  const linked = new Map<string, string[]>([...stays.values()].flatMap((stay) => [[stay.invoiceId, [stay.folioId]], [stay.folioId, [stay.invoiceId]]]));
  // Only explicit dining VAT invoices (`*餐饮服务*`, `*生产生活服务*餐饮服务|餐费|餐饮费`) participate in 餐饮小票
  // pairing; other VAT e-invoices that default to 招待费 (ADR-0045) need no companion dining receipt.
  const isExplicitDiningInvoice = (materialId: string) => {
    const w = workedById.get(materialId);
    return w?.resolved?.kind === 'vat_invoice' && isDiningVatItem(w.values['itemName']);
  };
  const diningInvoices = ordered.filter(({ material, draft }) => draft.category.code === 'hospitality' && isExplicitDiningInvoice(material.materialId));
  const diningReceipts = includedWorked.filter((w) => w.resolved?.kind === 'dining_receipt' && !w.reference && !w.items.some(isOpen));
  const receiptIds = new Set(diningReceipts.map((receipt) => receipt.m.materialId));
  const dining = deriveDiningEvidence({
    invoices: diningInvoices.map(({ material, draft }) => ({ invoiceId: material.materialId, amount: draft.grossAmount, label: material.fileName + ' · ' + draft.grossAmount + ' 元' })),
    sources: includedWorked.map((w) => {
      const selected = fieldAnswer(answers.get(editAddress(w.m.materialId, DINING_INVOICE_FIELD)) ?? null)['value'];
      return { receiptId: w.m.materialId, paidAmount: receiptIds.has(w.m.materialId) ? w.values['paidAmount'] ?? null : null, selectedInvoiceId: selected && selected !== 'auto' ? selected : null };
    }),
  });
  const receiptByInvoice = new Map(dining.pairs.map(({ invoiceId, receiptId }) => [invoiceId, receiptId]));
  for (const { invoiceId, receiptId } of dining.pairs) {
    linked.set(invoiceId, [receiptId]);
    linked.set(receiptId, [invoiceId]);
  }
  const assignmentOf = (receiptId: string): DiningAssignment => {
    const decision = dining.decisions.get(receiptId);
    return {
      address: editAddress(receiptId, DINING_INVOICE_FIELD),
      selection: decision?.kind === 'selected_failed' ? { kind: 'selected_stale', invoiceId: decision.invoiceId, reason: diningProblem(decision.problem) }
        : decision?.kind === 'selected_paired' ? { kind: 'selected_valid', invoiceId: decision.invoiceId } : { kind: 'automatic' },
      options: dining.invoiceChoices(receiptId),
    };
  };
  for (const w of includedWorked) {
    const receiptId = w.m.materialId;
    const decision = dining.decisions.get(receiptId);
    const assignment = assignmentOf(receiptId);
    if (receiptIds.has(receiptId) || decision?.kind === 'selected_failed') {
      editables.set(assignment.address, { address: assignment.address, materialId: receiptId, field: DINING_INVOICE_FIELD, label: '关联餐饮发票', editClass: 'choice', format: 'text', allowed: ['auto', ...assignment.options.map((option) => option.invoiceId)], check: (value) => dining.judgeAssignment(receiptId, value) });
    }
    for (const item of w.items) {
      if (!item.manualKinds.some((kind) => kind.kind === 'dining_receipt')) continue;
      item.manualKinds = item.manualKinds.map((kind) => kind.kind === 'dining_receipt' ? { ...kind, diningAssignment: assignment } : kind);
      const previousCheck = answerables.get(item.itemId)?.check;
      answerables.set(item.itemId, { item, check: (answer) => {
        const failed = previousCheck?.(answer);
        if (failed) return failed;
        const values = fieldAnswer(answer);
        const invoiceId = values[DINING_INVOICE_KEY];
        return values[MANUAL_KIND_KEY] === 'dining_receipt' && invoiceId ? dining.judgeAssignment(receiptId, invoiceId, values['paidAmount'] ?? null) : null;
      } });
    }
  }

  // 支付截图 materials, placed with the 住宿 invoices (ADR-0032), only over a finished run like the trio below.
  const invoiceNo = new Map([...new Set(drafts.map((d) => d.material.materialId))].map((id, index) => [id, index + 1]));
  const folioValues = new Map(folios.map((folio) => [folio.materialId, folio.values]));
  const adoptedDates = new Map(stayInvoices.map((invoice) => [invoice.materialId, adoptedStayDates(invoice.materialId, stays.get(invoice.materialId), answers)]));
  const paymentStays = stayInvoices.map((invoice): LabelledStay => {
    const stay = stays.get(invoice.materialId);
    const hotel = stay ? folioValues.get(stay.folioId)?.['hotelName'] : undefined;
    const dates = adoptedDates.get(invoice.materialId);
    const seller = invoice.values['sellerName'];
    const totalAmount = invoice.values['totalAmount'] ?? '';
    return {
      invoiceId: invoice.materialId,
      totalAmount,
      checkIn: dates?.checkIn ?? null,
      checkOut: dates?.checkOut ?? null,
      issueDate: invoice.values['issueDate'] ?? null,
      hotelNames: [hotel, seller].filter((name): name is string => Boolean(name)),
      label: PAYMENT_COPY.stayLabel(`发票${invoiceNo.get(invoice.materialId)}`, hotel ?? seller ?? null, dates ? `${dates.checkIn}~${dates.checkOut}` : null, totalAmount),
    };
  });
  const shots = includedWorked.flatMap((w) => (w.resolved?.kind === 'payment_screenshot' && !w.items.some(isOpen) ? [{ materialId: w.m.materialId, fileName: w.m.fileName, values: w.values }] : []));
  const payments = results && waiting === 0 ? checkPayments(shots, paymentStays, new Set(screenshots.keys()), answers) : null;
  for (const editable of payments?.editables ?? []) editables.set(editable.address, editable);
  for (const items of payments?.items.values() ?? []) {
    for (const item of items) answerables.set(item.itemId, { item });
    pendingItems.push(...items);
  }
  for (const [shotId, invoiceId] of payments?.placement.assigned ?? []) {
    linked.set(shotId, [invoiceId]);
    linked.set(invoiceId, [...(linked.get(invoiceId) ?? []), shotId]);
  }

  // The 住宿 trio (#213), only over a finished run: a folio still being read is not yet missing.
  const trio = results && waiting === 0 ? checkStayTrios(stayInvoices, folios, [...stays.values()], screenshots, payments?.paid ?? new Map(), answers) : { trios: [], items: new Map<string, PendingItem[]>(), checks: new Map<string, AnswerCheck>() };
  for (const items of trio.items.values()) {
    for (const item of items) {
      const check = trio.checks.get(item.itemId);
      answerables.set(item.itemId, check ? { item, check } : { item });
    }
    pendingItems.push(...items);
  }

  const diningItems = new Map<string, PendingItem[]>();
  if (results && waiting === 0) {
    const unpairedPaidAmounts = [...new Set(diningReceipts.filter((receipt) => !linked.has(receipt.m.materialId)).flatMap((receipt) => receipt.values['paidAmount'] ? [receipt.values['paidAmount']] : []))];
    for (const { material, draft } of diningInvoices) {
      const missingItemId = `${DINING_ITEM_CODES.receiptMissing}.${material.materialId}`;
      const mismatchItemId = `${DINING_ITEM_CODES.amountMismatch}.${material.materialId}`;
      // Carry the latest absence / manual-date answer across `dining_amount_mismatch` <-> `dining_receipt_missing`
      // transitions so excluding an unrelated mismatched receipt never re-opens an already resolved invoice.
      let priorAnswer: PendingAnswer | null = null;
      for (const [id, value] of answers) {
        if (id === missingItemId || id === mismatchItemId) priorAnswer = value;
      }
      if (receiptByInvoice.has(material.materialId) && !priorAnswer) continue;
      const mismatch = !receiptByInvoice.has(material.materialId) && unpairedPaidAmounts.length > 0 && !unpairedPaidAmounts.includes(draft.grossAmount);
      const code = mismatch ? DINING_ITEM_CODES.amountMismatch : DINING_ITEM_CODES.receiptMissing;
      const copy = mismatch ? DINING_COPY.amountMismatch : DINING_COPY.receiptMissing;
      const why = mismatch ? DINING_COPY.amountMismatch.why(draft.grossAmount, unpairedPaidAmounts) : DINING_COPY.receiptMissing.why(draft.grossAmount);
      const base = choice(`${code}.${material.materialId}`, material.materialId, copy.title(material.fileName), why, [EXCLUDE]);
      const proposed = missingReference(
        base,
        [{ key: 'date', label: '实际用餐日期', required: true, format: 'date', placeholder: 'YYYY-MM-DD' }],
        { confirmNoneLabel: '确认没有小票' },
      );
      const itemAnswers = priorAnswer ? new Map([...answers, [proposed.itemId, priorAnswer]]) : answers;
      const item = settle(proposed, itemAnswers);
      if (!fieldAnswer(item.answer).date) item.answer = { ...fieldAnswer(item.answer), date: draft.date };
      if (receiptByInvoice.has(material.materialId)) {
        delete item.referenceSupplement;
        item.title = `餐饮发票「${material.fileName}」的用餐日期`;
        item.why = '';
      } else {
        item.dining = { kind: 'invoice', supplement: 'receipt' };
      }
      const receiptId = receiptByInvoice.get(material.materialId);
      const receipt = diningReceipts.find(receipt => receipt.m.materialId === receiptId);
      const manualDate = fieldAnswer(item.answer).choice === MANUAL_FILL_CHOICE ? fieldAnswer(item.answer).date : undefined;
      const receiptDate = receipt?.values.receiptDate;
      if (receipt && manualDate && receiptDate && receiptDate !== manualDate) {
        const conflictId = `dining_date_conflict.${material.materialId}.${receiptId}.${manualDate}.${receiptDate}`;
        const conflict = settle(choice(conflictId, receipt.m.materialId, '餐饮小票日期与手工填写的用餐日期不同', `手工填写：${manualDate}；餐饮小票：${receiptDate}`, [{ key: 'adopt', label: '采用餐饮小票日期' }, { ...EXCLUDE, label: '排除餐饮小票，保留手工日期' }]), answers);
        diningItems.set(receipt.m.materialId, [conflict]);
        answerables.set(conflict.itemId, { item: conflict });
        pendingItems.push(conflict);
      }
      diningItems.set(material.materialId, [item]);
      answerables.set(item.itemId, { item });
      pendingItems.push(item);
    }
    for (const receipt of diningReceipts) {
      const { materialId, fileName } = receipt.m;
      if (linked.has(materialId) || dining.decisions.get(materialId)?.kind === 'selected_failed') continue;
      const item = settle(choice(`${DINING_ITEM_CODES.invoiceMissing}.${materialId}`, materialId, DINING_COPY.invoiceMissing.title(fileName), DINING_COPY.invoiceMissing.why(receipt.values['paidAmount']), [EXCLUDE]), answers);
      item.dining = { kind: 'receipt', supplement: 'invoice', assignment: assignmentOf(materialId) };
      diningItems.set(materialId, [item]);
      answerables.set(item.itemId, { item });
      pendingItems.push(item);
    }
  }

  if (results && waiting === 0) {
    for (const decision of dining.decisions.values()) {
      if (decision.kind !== 'selected_paired' && decision.kind !== 'selected_failed') continue;
      const item = choice('dining_association.' + decision.receiptId, decision.receiptId, '餐饮小票关联发票', decision.kind === 'selected_failed' ? diningProblem(decision.problem) : '已按你的选择关联发票，实付金额与发票价税合计一致。', [EXCLUDE]);
      item.dining = { kind: 'receipt', supplement: null, assignment: assignmentOf(decision.receiptId) };
      item.status = decision.kind === 'selected_paired' ? 'resolved' : 'open';
      item.answer = { value: decision.invoiceId };
      diningItems.set(decision.receiptId, [...(diningItems.get(decision.receiptId) ?? []), item]);
      answerables.set(item.itemId, { item });
      pendingItems.push(item);
    }
  }

  const materialViews = materials.flatMap((m): Material[] => {
    if (variantPlan.mergedMaterialIds.has(m.materialId)) return [];
    const outcome = results?.outcomes.get(m.materialId);
    const recognised = outcome?.outcome === 'recognised' ? outcome : null;
    if (m.excluded) {
      const identity = recognised ? { kind: recognised.kind, layout: recognised.layout, kindLabel: recognised.kindLabel } : {};
      return [{ ...baseMaterial(m), ...identity, role: 'excluded', status: 'excluded', checkText: INVENTORY_COPY.excludedCheck }];
    }
    const view = views.get(m.materialId) ?? baseMaterial(m);
    const laterItems = [...(trio.items.get(m.materialId) ?? []), ...(payments?.items.get(m.materialId) ?? []), ...(diningItems.get(m.materialId) ?? [])];
    const note = payments?.notes.get(m.materialId);
    const assignment = payments?.assignments.get(m.materialId);
    return [{
      ...view,
      variants: (variantPlan.variantsByCanonical.get(m.materialId) ?? []).map(variantView),
      status: laterItems.some(isOpen) ? 'pending' : view.status,
      checkText: note ? [view.checkText, note].filter(Boolean).join('；') : view.checkText,
      pendingItemIds: [...view.pendingItemIds, ...laterItems.map((item) => item.itemId)],
      linkedMaterialIds: linked.get(m.materialId) ?? view.linkedMaterialIds,
      ...(assignment ? { payment: assignment } : {}),
    }];
  });

  const reviewReasonOf = (w: Worked | undefined, fieldKey: string): ReviewFieldReason | null => {
    if (!w?.resolved) return null;
    const source = w.sources.get(fieldKey);
    if (!source || source === 'user') return null;
    if (isModelSource(source)) return 'ai_fallback';
    if (w.m.mediaType === 'image' || w.resolved.ocrBacked === true) return 'photo_ocr';
    return null;
  };
  const pushReviewField = (
    target: LineReviewField[],
    lineField: LineReviewFieldKey,
    source: Worked | undefined,
    fieldKey: string,
    label: string,
    format: LineReviewField['format'],
  ) => {
    if (!source) return;
    const reason = reviewReasonOf(source, fieldKey);
    if (!reason) return;
    if (editables.get(editAddress(source.m.materialId, fieldKey))?.editClass !== 'fact_correctable') return;
    target.push({ lineField, materialId: source.m.materialId, fieldKey, label, format, reason });
  };

  const events: ExpenseEvent[] = [];
  const lines: Line[] = [];
  ordered.forEach(({ material, draft: own, leg, referenceMaterialIds: legReferences, evidenceNote: legNote }, index) => {
    // One line per leg of a split invoice: `<materialId>.<leg>` (1-based leg).
    const key = leg === null ? material.materialId : `${material.materialId}.${leg}`;
    const eventId = `event.${key}`;
    const stay = stays.get(material.materialId);
    const detail = diningItems.get(material.materialId)?.find((item) => item.expenseDetails && item.status === 'resolved');
    const adoptedReceipt = diningReceipts.find(receipt => receipt.m.materialId === receiptByInvoice.get(material.materialId));
    const adoptedDate = diningItems.get(adoptedReceipt?.m.materialId ?? '')?.find(item => item.itemId.startsWith('dining_date_conflict.') && fieldAnswer(item.answer).choice === 'adopt') ? adoptedReceipt?.values.receiptDate : undefined;
    const actualDate = adoptedDate ?? (detail && fieldAnswer(detail.answer)[PENDING_CHOICE_KEY] === MANUAL_FILL_CHOICE ? fieldAnswer(detail.answer)['date'] : undefined);
    const dates = adoptedDates.get(material.materialId);
    const draft = dates ? { ...own, date: dates.checkIn, endDate: dates.checkOut } : actualDate ? { ...own, date: actualDate } : own;
    const receiptId = receiptByInvoice.get(material.materialId);
    const referenceMaterialIds = stay ? [stay.folioId] : receiptId ? [receiptId] : legReferences;
    const trip = { city: draft.city ?? null, origin: draft.origin ?? null, destination: draft.destination ?? null };
    const reviewFields: LineReviewField[] = [];
    const voucherWorked = workedById.get(material.materialId);
    const itineraryWorked = legReferences.map((id) => workedById.get(id)).find((w) => w?.resolved?.kind === 'ride_itinerary');
    if (stay) {
      const folioWorked = workedById.get(stay.folioId);
      pushReviewField(reviewFields, 'date', folioWorked, 'checkIn', fieldLabel('hotel_folio', 'checkIn'), 'date');
      pushReviewField(reviewFields, 'endDate', folioWorked, 'checkOut', fieldLabel('hotel_folio', 'checkOut'), 'date');
    } else if (itineraryWorked) {
      const segIndex = leg === null ? 0 : leg - 1;
      pushReviewField(reviewFields, 'date', itineraryWorked, `segments[${segIndex}].date`, fieldLabel('ride_itinerary', `segments[${segIndex}].date`), 'date');
      if (trip.city) pushReviewField(reviewFields, 'city', itineraryWorked, `segments[${segIndex}].city`, fieldLabel('ride_itinerary', `segments[${segIndex}].city`), 'text');
      if (trip.origin) pushReviewField(reviewFields, 'origin', itineraryWorked, `segments[${segIndex}].origin`, fieldLabel('ride_itinerary', `segments[${segIndex}].origin`), 'text');
      if (trip.destination) pushReviewField(reviewFields, 'destination', itineraryWorked, `segments[${segIndex}].destination`, fieldLabel('ride_itinerary', `segments[${segIndex}].destination`), 'text');
    } else if (voucherWorked?.resolved?.kind === 'taxi_receipt') {
      pushReviewField(reviewFields, 'date', voucherWorked, 'travelDate', fieldLabel('taxi_receipt', 'travelDate'), 'date');
      if (trip.city) pushReviewField(reviewFields, 'city', voucherWorked, 'city', fieldLabel('taxi_receipt', 'city'), 'text');
    } else if (!actualDate && voucherWorked?.resolved?.kind === 'vat_invoice') {
      pushReviewField(reviewFields, 'date', voucherWorked, 'issueDate', fieldLabel('vat_invoice', 'issueDate'), 'date');
    }
    events.push({ eventId, no: index + 1, voucherMaterialId: material.materialId, referenceMaterialIds, category: draft.category, summary: draft.summary, evidenceNote: detail && !receiptId ? (actualDate ? `无餐饮小票；实际用餐日期由员工填写：${actualDate}` : '员工确认没有餐饮小票，按发票金额与开票日期报销') : dates && !stay ? `无结账单；实际住宿日期由员工填写：${dates.checkIn} 至 ${dates.checkOut}` : stay?.note ?? legNote, date: draft.date, endDate: draft.endDate, ...trip, grossAmount: draft.grossAmount });
    lines.push({
      lineId: `line.${key}`,
      no: index + 1,
      voucherMaterialId: material.materialId,
      invoiceLabel: `发票${invoiceNo.get(material.materialId)}`,
      eventId,
      date: draft.date,
      endDate: draft.endDate,
      category: draft.category,
      description: draft.description,
      ...trip,
      route: draft.route ?? null,
      maskedNumber: draft.maskedNumber,
      projectCode: null,
      projectName: null,
      expenseItemCode: null,
      expenseItemName: null,
      invoiceType: draft.invoiceType,
      invoiceTypeSource: draft.invoiceTypeSource,
      referenceMaterialIds,
      grossAmount: draft.grossAmount,
      netAmount: draft.netAmount,
      taxAmount: draft.taxAmount,
      reviewFields,
    });
  });

  const openPendingItems = pendingItems.filter(isOpen).length;
  const grouped = new Set([...events.flatMap((e) => [e.voucherMaterialId, ...e.referenceMaterialIds]), ...(payments?.placement.assigned.keys() ?? [])]);
  const done = results !== null && waiting === 0;
  const progress: RunProgress = {
    status: !results ? 'not_started' : done ? 'done' : 'running',
    waitingBy,
    hasImages: materials.some((m) => !m.excluded && m.mediaType === 'image'),
    finishedAt: done ? (results?.finishedAt ?? results?.startedAt ?? null) : null,
    ungroupedMaterialIds: done ? materialViews.filter((v) => !grouped.has(v.materialId) && (v.status === 'excluded' || v.status === 'pending' || v.role !== 'primary_voucher')).map((v) => v.materialId) : [],
  };
  return { materials: materialViews, pendingItems, events: done ? events : [], lines: done ? lines : [], progress, waiting, openPendingItems, answerables, editables, claims, trios: trio.trios };
}

// The line-level edit is a presentation value over the description; checks never read it.
function lineEdits(materialId: string, draft: ResolvedLineDraft, answers: StoredAnswers, editables: Map<string, Editable>): ResolvedLineDraft {
  const description: Editable = { address: editAddress(materialId, DESCRIPTION), materialId, field: DESCRIPTION, label: '明细描述', editClass: 'presentation', format: 'text', allowed: null };
  editables.set(description.address, description);
  return {
    ...draft,
    description: editedValue(description, answers.get(description.address)) ?? draft.description,
  };
}

function baseMaterial(m: ViewMaterial): Material {
  return {
    materialId: m.materialId,
    batchId: m.batchId,
    fileName: m.fileName,
    relativePath: m.relativePath,
    contentHash: m.contentHash,
    size: m.size,
    kind: null,
    layout: null,
    kindLabel: INVENTORY_COPY.uploaded,
    categoryLabel: null,
    role: 'uploaded',
    shape: m.mediaType === 'image' ? 'photo' : 'portrait',
    mediaType: m.mediaType,
    status: 'uploaded',
    checkText: '',
    linkedMaterialIds: [],
    pendingItemIds: [],
    originalUrl: null,
    previewUrl: null,
    variants: [],
    fields: [],
  };
}
