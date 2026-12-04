import type { MaterialKind } from '@baox/contract';
import type { ParseOutcome } from './dispatch';
import type { EscalationReason } from './escalate';
import { requestChatJson, type VisionImage } from './llm-client';
import { modelIdFor, type LlmConfig, type LlmModality } from './llm-config';
import {
  FORBIDDEN_UNANCHORED_KINDS,
  LLM_KIND_HANDLERS,
  handlerForKind,
  independentClassificationHandlers,
  type LlmKindHandler,
} from './llm-kinds';

// L2 模型兜底 orchestrator (ADR-0044): constructs strictly single-material prompts (zero paired invoice totals or task
// context), calls the configured OpenAI-compatible endpoint, enforces hard invoice classification boundaries, judges
// every candidate through deterministic L3 checks, and degrades cleanly to the L1 outcome on any failure.

export type EscalationPayload = {
  materialId: string;
  fileName: string;
  reason: EscalationReason;
  modality: LlmModality;
  l1: ParseOutcome;
  ocrBacked: boolean;
  // Masked structured document text when modality === 'text'.
  text?: string;
  // Cropped/straightened photo JPEG or rendered scanned-PDF PNG pages when modality === 'vision'.
  images?: VisionImage[];
  // Decoded QR / barcode payloads from ParseDoc (used by #483 anchored vat_invoice repair).
  codes: readonly string[];
};

const SHARED_RULES_PROMPT = [
  '你是单份报销凭证的结构化字段提取助手。你只读取当前这一份材料，严禁编造或推测材料上不存在的信息。',
  '硬性规则：',
  '1. 只输出严格合法的 JSON 对象，不要输出任何额外解释文字。',
  '2. 每个提取字段必须使用 {"value": "规范化后的值", "quote": "材料上逐字照抄的原文片段"} 格式；如果字段在材料上缺失、模糊、反光、遮挡或无法确定，必须输出 null（宁缺毋猜）。',
  '3. 严禁反算金额，严禁凭地标/机场/火车站/公司名猜测网约车城市。',
  '4. 严禁把非发票材料归类为 vat_invoice 或 rail_ticket；若不属于允许的种类，必须返回 {"kind": "unknown"}。',
].join('\n');

function resolveTargetHandlers(payload: EscalationPayload): {
  anchoredKind: MaterialKind | null;
  handlers: LlmKindHandler[];
} {
  if (payload.l1.outcome === 'recognised') {
    const handler = handlerForKind(payload.l1.kind);
    if (!handler || !handler.allowAnchoredRepair({ ocrBacked: payload.ocrBacked, l1: payload.l1, codes: payload.codes })) {
      return { anchoredKind: payload.l1.kind, handlers: [] };
    }
    return { anchoredKind: payload.l1.kind, handlers: [handler] };
  }
  // Support anchored-only handlers (such as QR-anchored photo vat_invoice repair in #483) without ever allowing
  // unanchored classification of forbidden kinds.
  for (const handler of Object.values(LLM_KIND_HANDLERS)) {
    if (!handler || handler.allowIndependentClassification) continue;
    if (handler.allowAnchoredRepair({ ocrBacked: payload.ocrBacked, l1: payload.l1, codes: payload.codes })) {
      return { anchoredKind: handler.kind, handlers: [handler] };
    }
  }
  return { anchoredKind: null, handlers: independentClassificationHandlers(payload.ocrBacked) };
}

export function canAttemptL2(payload: Pick<EscalationPayload, 'l1' | 'ocrBacked' | 'codes'>): boolean {
  return resolveTargetHandlers(payload as EscalationPayload).handlers.length > 0;
}

function buildSystemPrompt(handlers: readonly LlmKindHandler[], anchoredKind: MaterialKind | null): string {
  const allowedKinds = handlers.map((h) => `"${h.kind}"`).join(' | ');
  const scopeLine = anchoredKind
    ? `请按材料种类 "${anchoredKind}" 提取字段（若材料内容无法确认属于该种类，返回 {"kind": "unknown"}）。`
    : `只允许识别为以下种类之一：${allowedKinds}；否则返回 {"kind": "unknown"}。`;
  return [SHARED_RULES_PROMPT, scopeLine, ...handlers.map((h) => h.schemaPrompt)].join('\n\n');
}

export type L2ExecutionOptions = {
  signal?: AbortSignal;
};

export type L2ExecutionResult = {
  outcome: ParseOutcome;
  // True when the configured model endpoint returned a valid JSON decision (safe to cache).
  // False when skipped, unconfigured, timed out, rate-limited, HTTP erroring, or returning malformed JSON.
  completed: boolean;
  modelId: string | null;
  failureReason?: string;
};

export async function executeL2Fallback(
  payload: EscalationPayload,
  config: LlmConfig,
  options: L2ExecutionOptions = {},
): Promise<L2ExecutionResult> {
  const { anchoredKind, handlers } = resolveTargetHandlers(payload);
  if (handlers.length === 0) return { outcome: payload.l1, completed: false, modelId: null, failureReason: 'not_applicable' };

  const model = modelIdFor(config, payload.modality);
  if (!model) return { outcome: payload.l1, completed: false, modelId: null, failureReason: 'unconfigured' };

  if (payload.modality === 'text' && !payload.text?.trim()) {
    return { outcome: payload.l1, completed: false, modelId: model, failureReason: 'empty_text' };
  }
  if (payload.modality === 'vision' && (!payload.images || payload.images.length === 0)) {
    return { outcome: payload.l1, completed: false, modelId: model, failureReason: 'empty_images' };
  }

  const systemPrompt = buildSystemPrompt(handlers, anchoredKind);
  const userText =
    payload.modality === 'text'
      ? `以下是单份材料的原文内容，请按要求提取 JSON：\n\n${payload.text}`
      : '请直接阅读所附单份材料图片，按要求提取 JSON。模糊或看不清的字段留空（null），不要猜测。';

  const response = await requestChatJson(
    config,
    {
      model,
      systemPrompt,
      userText,
      ...(payload.modality === 'vision' ? { images: payload.images } : {}),
    },
    options.signal,
  );
  const attemptedFallback =
    payload.l1.outcome === 'recognised' || payload.l1.outcome === 'unrecognised'
      ? { ...payload.l1, l2Attempted: true }
      : payload.l1;
  if (!response.ok) return { outcome: attemptedFallback, completed: false, modelId: model, failureReason: response.reason };

  const raw = response.data;
  const returnedKind = typeof raw['kind'] === 'string' ? raw['kind'].trim() : '';

  // Hard safety boundary: unconditionally refuse unanchored vat_invoice / rail_ticket classification.
  if (anchoredKind === null && FORBIDDEN_UNANCHORED_KINDS.has(returnedKind)) {
    return { outcome: attemptedFallback, completed: true, modelId: model };
  }
  if (!returnedKind || returnedKind === 'unknown') return { outcome: attemptedFallback, completed: true, modelId: model };
  if (anchoredKind !== null && returnedKind !== anchoredKind) return { outcome: attemptedFallback, completed: true, modelId: model };

  const handler = handlers.find((h) => h.kind === returnedKind);
  if (!handler) return { outcome: attemptedFallback, completed: true, modelId: model };

  const judged = handler.judge(raw, {
    modality: payload.modality,
    modelId: model,
    ocrBacked: payload.ocrBacked,
    l1Layout: payload.l1.outcome === 'recognised' ? payload.l1.layout : null,
    ...(payload.modality === 'text' && payload.text !== undefined ? { docText: payload.text } : {}),
    codes: payload.codes,
  });

  return { outcome: judged ?? attemptedFallback, completed: true, modelId: model };
}

export async function runL2Fallback(payload: EscalationPayload, config: LlmConfig, options: L2ExecutionOptions = {}): Promise<ParseOutcome> {
  return (await executeL2Fallback(payload, config, options)).outcome;
}
