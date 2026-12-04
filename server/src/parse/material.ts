import type { ParseDoc } from './doc';
import { dispatch, type ParseOutcome } from './dispatch';
import { isPhotoOrScanned, modalityOf, shouldEscalate } from './escalate';
import type { Layout } from './layout';
import { LAYOUTS } from './layouts';
import { serializeDocText, type VisionImage } from './llm-client';
import type { LlmConfig, LlmModality } from './llm-config';
import { canAttemptL2, executeL2Fallback, runL2Fallback, type EscalationPayload, type L2ExecutionOptions, type L2ExecutionResult } from './llm-fallback';
import { mediumOf, readDoc } from './media';
import { OcrFailedError, reasonOf, UnreadableDocumentError, type DocReaders } from './readers';

// One material in, one parser outcome out: read the document model through the reader of the material's sniffed
// medium (`media.ts`), run deterministic L1 dispatch, and optionally escalate to L2 模型兜底 (ADR-0044).
// `runL1` and `runL2` expose the two-phase seam so #484 can run CPU-bound L1 serially inside the parse worker while
// executing bounded-concurrency L2 network calls and content-addressed caching in the main process.

// `mime` is the type the original was stored under; recognition decides the medium itself, from the bytes.
export type ParseInput = { materialId: string; fileName: string; mime: string; bytes: Uint8Array };

export type VisionImagePreparer = (input: ParseInput, doc: ParseDoc) => Promise<VisionImage[]>;

export type L1Options = {
  // Set false when L2 is disabled so L1 pays zero extra image/PDF rasterisation work.
  prepareEscalation?: boolean;
  prepareVisionImages?: VisionImagePreparer;
  // Used by #484 per-material 「用 AI 重新识别」 to force L2 payload preparation even if L1 succeeded.
  forceL2?: boolean;
};

export type L1Result = {
  outcome: ParseOutcome;
  escalation: EscalationPayload | null;
  modality?: LlmModality;
};

export type ParseMaterialOptions = {
  llm?: LlmConfig | null;
  prepareVisionImages?: VisionImagePreparer;
  forceL2?: boolean;
};

const MAX_VISION_PDF_PAGES = 8;

async function defaultPrepareVisionImages(input: ParseInput, doc: ParseDoc): Promise<VisionImage[]> {
  if (input.bytes.length === 0) return [];
  const medium = mediumOf(input);
  if (medium === 'pdf' || doc.scanned) {
    const { renderPdfPages } = await import('./pdf');
    const pages = await renderPdfPages(input.bytes);
    return pages.slice(0, MAX_VISION_PDF_PAGES).map((bytes) => ({ mime: 'image/png' as const, bytes }));
  }
  const { prepareImageForVision } = await import('./preprocess');
  const jpeg = await prepareImageForVision(input.bytes);
  return [{ mime: 'image/jpeg' as const, bytes: jpeg }];
}

export async function runL1(
  input: ParseInput,
  readers: DocReaders,
  layouts: readonly Layout[] = LAYOUTS,
  options: L1Options = {},
): Promise<L1Result> {
  let doc: ParseDoc;
  try {
    doc = await readDoc(input, readers);
  } catch (error) {
    if (error instanceof UnreadableDocumentError) {
      return { outcome: { outcome: 'unrecognised', reason: 'unreadable_document' }, escalation: null };
    }
    return { outcome: { outcome: 'failed', retryable: error instanceof OcrFailedError, reason: reasonOf(error) }, escalation: null };
  }

  let l1: ParseOutcome;
  try {
    l1 = dispatch(doc, layouts);
  } catch (error) {
    return { outcome: { outcome: 'failed', retryable: false, reason: reasonOf(error) }, escalation: null };
  }

  const modality = modalityOf(doc);
  const autoReason = shouldEscalate(doc, l1);
  if (l1.outcome === 'recognised' && autoReason === 'low_ocr_confidence') {
    l1 = { ...l1, l1LowOcr: true };
  }

  if (options.prepareEscalation === false) return { outcome: l1, escalation: null, modality };

  const reason = autoReason ?? (options.forceL2 && l1.outcome !== 'failed' ? 'unrecognised' : null);
  if (!reason) return { outcome: l1, escalation: null, modality };

  const ocrBacked = isPhotoOrScanned(doc);
  if (!canAttemptL2({ l1, ocrBacked, codes: doc.codes })) {
    return { outcome: l1, escalation: null, modality };
  }

  if (modality === 'text') {
    const text = serializeDocText(doc);
    if (!text.trim()) return { outcome: l1, escalation: null, modality };
    return {
      outcome: l1,
      modality,
      escalation: {
        materialId: input.materialId,
        fileName: input.fileName,
        reason,
        modality,
        l1,
        ocrBacked,
        text,
        codes: doc.codes,
      },
    };
  }

  const prepareVision = options.prepareVisionImages ?? defaultPrepareVisionImages;
  let images: VisionImage[];
  try {
    images = await prepareVision(input, doc);
  } catch {
    return { outcome: l1, escalation: null, modality };
  }
  if (images.length === 0) return { outcome: l1, escalation: null, modality };

  return {
    outcome: l1,
    modality,
    escalation: {
      materialId: input.materialId,
      fileName: input.fileName,
      reason,
      modality,
      l1,
      ocrBacked,
      images,
      codes: doc.codes,
    },
  };
}

export async function runL2(escalation: EscalationPayload, llmConfig: LlmConfig, options: L2ExecutionOptions = {}): Promise<ParseOutcome> {
  return runL2Fallback(escalation, llmConfig, options);
}

export async function runL2Detailed(
  escalation: EscalationPayload,
  llmConfig: LlmConfig,
  options: L2ExecutionOptions = {},
): Promise<L2ExecutionResult> {
  return executeL2Fallback(escalation, llmConfig, options);
}

export async function parseMaterial(
  input: ParseInput,
  readers: DocReaders,
  layouts: readonly Layout[] = LAYOUTS,
  options: ParseMaterialOptions = {},
): Promise<ParseOutcome> {
  const llm = options.llm ?? null;
  const { outcome, escalation } = await runL1(input, readers, layouts, {
    prepareEscalation: llm !== null,
    ...(options.prepareVisionImages ? { prepareVisionImages: options.prepareVisionImages } : {}),
    ...(options.forceL2 ? { forceL2: options.forceL2 } : {}),
  });
  if (!llm || !escalation) return outcome;
  return runL2(escalation, llm);
}

export type { EscalationPayload, L2ExecutionOptions, L2ExecutionResult } from './llm-fallback';
