import type { Db } from '../db/database';
import type { ParseOutcome } from './dispatch';
import { LLM_PROMPT_VERSION, type LlmConfig, type LlmModality } from './llm-config';

// Content-addressed SQLite cache for completed L2 模型兜底 outcomes (ADR-0044, #484).
// Keyed by `(blob_sha256, prompt_version, model_id)` so re-inventories reuse cached outcomes for unchanged blobs while
// bumping the prompt/parser version or switching models naturally misses stale entries.

export type LlmCacheWrite = {
  blobSha256: string;
  promptVersion: string;
  modelId: string;
  modality: LlmModality;
  outcome: ParseOutcome;
  createdAt?: string;
};

export type LlmParseCache = {
  get(blobSha256: string, promptVersion: string, modelId: string): Promise<ParseOutcome | null>;
  put(entry: LlmCacheWrite, tx?: Db): Promise<void>;
};

const now = () => `${new Date().toISOString().slice(0, 19)}Z`;

// Combines the configured L2 prompt version (and optional reasoningEffort) with the L1 layout/parserVersion when L1
// anchored the material, so bumping the prompt version, changing reasoning effort, OR upgrading the underlying L1
// layout invalidates stale cache entries cleanly.
export function cachePromptVersion(
  promptVersionOrConfig: string | Pick<LlmConfig, 'promptVersion' | 'reasoningEffort'>,
  l1: ParseOutcome,
): string {
  const base =
    typeof promptVersionOrConfig === 'string'
      ? promptVersionOrConfig
      : (promptVersionOrConfig.promptVersion ?? LLM_PROMPT_VERSION);
  const effort = typeof promptVersionOrConfig === 'string' ? undefined : promptVersionOrConfig.reasoningEffort;
  const scoped = effort ? `${base}|effort=${effort}` : base;
  if (l1.outcome === 'recognised') {
    return `${scoped}|${l1.kind}/${l1.layout}@${l1.parserVersion}`;
  }
  return scoped;
}

export function createLlmCache(db: Db): LlmParseCache {
  return {
    async get(blobSha256, promptVersion, modelId) {
      const row = await db
        .selectFrom('llm_parse_cache')
        .select('outcome')
        .where('blob_sha256', '=', blobSha256)
        .where('prompt_version', '=', promptVersion)
        .where('model_id', '=', modelId)
        .executeTakeFirst();
      if (!row) return null;
      try {
        return JSON.parse(row.outcome) as ParseOutcome;
      } catch {
        return null;
      }
    },
    async put(entry, tx = db) {
      const createdAt = entry.createdAt ?? now();
      const serialized = JSON.stringify(entry.outcome);
      await tx
        .insertInto('llm_parse_cache')
        .values({
          blob_sha256: entry.blobSha256,
          prompt_version: entry.promptVersion,
          model_id: entry.modelId,
          modality: entry.modality,
          outcome: serialized,
          created_at: createdAt,
        })
        .onConflict((oc) =>
          oc.columns(['blob_sha256', 'prompt_version', 'model_id']).doUpdateSet({
            modality: entry.modality,
            outcome: serialized,
            created_at: createdAt,
          }),
        )
        .execute();
    },
  };
}
