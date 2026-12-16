import { isModelSource } from '@baox/contract';

// Optional OpenAI-compatible HTTP endpoint settings for L2 模型兜底 (ADR-0044).
// Absent `BAOX_LLM_BASE_URL` (or missing both model IDs) disables L2 cleanly so 材料盘点 stays purely local L1.

export type LlmModality = 'text' | 'vision';
export type LlmReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

const REASONING_EFFORTS: ReadonlySet<string> = new Set<LlmReasoningEffort>(['minimal', 'low', 'medium', 'high', 'xhigh']);

export type LlmConfig = {
  baseUrl: string;
  apiKey: string;
  textModel: string;
  visionModel: string;
  timeoutMs: number;
  // Bounded outbound L2 concurrency (1..4); consumed by #484 concurrent L2 coordinator.
  concurrency: number;
  // Optional OpenAI-compatible `reasoning_effort` parameter (`BAOX_LLM_REASONING_EFFORT`).
  reasoningEffort?: LlmReasoningEffort;
  // Optional prompt/parser cache version override (defaults to `LLM_PROMPT_VERSION`).
  promptVersion?: string;
};

export const LLM_PROMPT_VERSION = '3';
export const DEFAULT_LLM_TIMEOUT_MS = 30_000;
export const DEFAULT_LLM_CONCURRENCY = 3;
export const MIN_LLM_CONCURRENCY = 1;
export const MAX_LLM_CONCURRENCY = 4;

const MODEL_ID_SAFE = /^[A-Za-z0-9._:@/-]+$/;

function parseHttpBaseUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseConcurrency(raw: string | undefined): number {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return DEFAULT_LLM_CONCURRENCY;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return DEFAULT_LLM_CONCURRENCY;
  return Math.min(MAX_LLM_CONCURRENCY, Math.max(MIN_LLM_CONCURRENCY, Math.floor(parsed)));
}

function parseReasoningEffort(raw: string | undefined): LlmReasoningEffort | undefined {
  const normalized = raw?.trim().toLowerCase() ?? '';
  return REASONING_EFFORTS.has(normalized) ? (normalized as LlmReasoningEffort) : undefined;
}

export function llmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const baseUrl = parseHttpBaseUrl(env['BAOX_LLM_BASE_URL']);
  if (!baseUrl) return null;
  const textModel = env['BAOX_LLM_TEXT_MODEL']?.trim() ?? '';
  const visionModel = env['BAOX_LLM_VISION_MODEL']?.trim() ?? '';
  if (!textModel && !visionModel) return null;
  const reasoningEffort = parseReasoningEffort(env['BAOX_LLM_REASONING_EFFORT']);
  return {
    baseUrl,
    apiKey: env['BAOX_LLM_API_KEY']?.trim() ?? '',
    textModel,
    visionModel,
    timeoutMs: parsePositiveInt(env['BAOX_LLM_TIMEOUT_MS'], DEFAULT_LLM_TIMEOUT_MS),
    concurrency: parseConcurrency(env['BAOX_LLM_CONCURRENCY']),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function modelIdFor(config: LlmConfig, modality: LlmModality): string | null {
  const id = (modality === 'text' ? config.textModel : config.visionModel).trim();
  return id.length > 0 ? id : null;
}

// Formats a valid `model:(text|vision)/<modelId>` candidate source (contract CANDIDATE_SOURCE_PATTERN).
export function modelSource(modality: LlmModality, modelId: string): string {
  const clean = MODEL_ID_SAFE.test(modelId) ? modelId : modelId.replace(/[^A-Za-z0-9._:@/-]+/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
  const source = `model:${modality}/${clean}`;
  return isModelSource(source) ? source : `model:${modality}/unknown`;
}
