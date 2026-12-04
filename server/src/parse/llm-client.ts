import { rows, type ParseDoc } from './doc';
import type { LlmConfig } from './llm-config';

// OpenAI-compatible HTTP client and text/vision request formatting for L2 模型兜底 (ADR-0044).
// Uses Node 24's built-in `fetch` + `AbortSignal.timeout`. Never throws on network, timeout, HTTP, or JSON errors so
// callers always degrade cleanly to the L1 outcome.

export const PRC_MOBILE_PATTERN = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

export function maskMobileNumbers(text: string): string {
  return text.replace(PRC_MOBILE_PATTERN, '1**********');
}

// Serialises a single clean text-layer PDF's positioned observations into reading-order lines, masking 11-digit PRC
// mobile numbers while leaving longer identifiers (such as 20-digit invoice numbers) intact.
export function serializeDocText(doc: ParseDoc): string {
  const pages: string[] = [];
  for (let page = 1; page <= doc.pageCount; page += 1) {
    const lines = rows(doc, page)
      .map((row) =>
        row
          .map((o) => o.raw.trim() || o.text.trim())
          .filter(Boolean)
          .join('  '),
      )
      .filter(Boolean);
    if (lines.length === 0) continue;
    pages.push(doc.pageCount > 1 ? `--- 第 ${page} 页 ---\n${lines.join('\n')}` : lines.join('\n'));
  }
  return maskMobileNumbers(pages.join('\n\n'));
}

export type VisionImage = {
  mime: 'image/jpeg' | 'image/png';
  bytes: Uint8Array;
};

export type ChatJsonRequest = {
  model: string;
  systemPrompt: string;
  userText: string;
  images?: readonly VisionImage[];
};

export type ChatJsonResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: string };

function extractContentText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((part) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean);
    return parts.length > 0 ? parts.join('\n') : null;
  }
  return null;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  let trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced?.[1]) trimmed = fenced[1].trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function requestChatJson(config: LlmConfig, req: ChatJsonRequest, signal?: AbortSignal): Promise<ChatJsonResult> {
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const userContent =
    req.images && req.images.length > 0
      ? [
          { type: 'text' as const, text: req.userText },
          ...req.images.map((image) => ({
            type: 'image_url' as const,
            image_url: { url: `data:${image.mime};base64,${Buffer.from(image.bytes).toString('base64')}` },
          })),
        ]
      : req.userText;

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.apiKey) headers['authorization'] = `Bearer ${config.apiKey}`;

  const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: combinedSignal,
      body: JSON.stringify({
        model: req.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: userContent },
        ],
      }),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return { ok: false, reason: 'timeout' };
    }
    return { ok: false, reason: 'network_error' };
  }

  if (!response.ok) {
    return { ok: false, reason: `http_${response.status}` };
  }

  let envelope: unknown;
  try {
    envelope = await response.json();
  } catch {
    return { ok: false, reason: 'invalid_envelope_json' };
  }

  const choices = envelope && typeof envelope === 'object' && 'choices' in envelope ? (envelope as { choices?: unknown }).choices : null;
  const first = Array.isArray(choices) ? choices[0] : null;
  const message = first && typeof first === 'object' && 'message' in first ? (first as { message?: unknown }).message : null;
  const rawContent = message && typeof message === 'object' && 'content' in message ? extractContentText((message as { content?: unknown }).content) : null;
  if (!rawContent) return { ok: false, reason: 'missing_content' };

  const data = parseJsonObject(rawContent);
  if (!data) return { ok: false, reason: 'invalid_content_json' };
  return { ok: true, data };
}
