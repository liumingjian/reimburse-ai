import { Agent as HttpAgent, request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { rows, type ParseDoc } from './doc';
import type { LlmConfig } from './llm-config';

// OpenAI-compatible HTTP client and text/vision request formatting for L2 模型兜底 (ADR-0044).
// Uses Node 24's built-in `fetch` for direct connections and pure-Node HTTP/CONNECT tunneling when `HTTPS_PROXY` /
// `HTTP_PROXY` / `ALL_PROXY` applies (honoring `NO_PROXY` / `no_proxy`), since Node's global `fetch` ignores proxy
// environment variables by default. Never throws on network, timeout, HTTP, or JSON errors so callers always degrade
// cleanly to the L1 outcome.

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

class ProxyConnectError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`proxy_connect_${status}`);
    this.status = status;
  }
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

function matchesNoProxy(targetUrl: URL, noProxyRaw: string): boolean {
  if (!noProxyRaw.trim()) return false;
  const targetHost = stripBrackets(targetUrl.hostname).toLowerCase();
  const targetPort = effectivePort(targetUrl);
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let ruleHost = entry;
    let rulePort: string | null = null;
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    if (bracketed?.[1]) {
      ruleHost = bracketed[1];
      rulePort = bracketed[2] ?? null;
    } else {
      const firstColon = entry.indexOf(':');
      const lastColon = entry.lastIndexOf(':');
      if (firstColon > 0 && firstColon === lastColon) {
        ruleHost = entry.slice(0, firstColon);
        rulePort = entry.slice(firstColon + 1) || null;
      }
    }
    if (rulePort && rulePort !== targetPort) continue;
    if (ruleHost.startsWith('.')) {
      const bare = ruleHost.slice(1);
      if (targetHost === bare || targetHost.endsWith(ruleHost)) return true;
    } else if (targetHost === ruleHost || targetHost.endsWith(`.${ruleHost}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyUrl(targetUrl: URL, env: NodeJS.ProcessEnv = process.env): URL | null {
  const noProxy = env['NO_PROXY'] ?? env['no_proxy'] ?? '';
  if (matchesNoProxy(targetUrl, noProxy)) return null;

  const raw =
    targetUrl.protocol === 'https:'
      ? env['HTTPS_PROXY'] || env['https_proxy'] || env['ALL_PROXY'] || env['all_proxy']
      : targetUrl.protocol === 'http:'
        ? env['HTTP_PROXY'] || env['http_proxy'] || env['ALL_PROXY'] || env['all_proxy']
        : undefined;
  if (!raw?.trim()) return null;

  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

type TransportResponse = {
  ok: boolean;
  status: number;
  bodyText: string;
};

function postJsonViaProxy(
  targetUrl: URL,
  proxyUrl: URL,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
): Promise<TransportResponse> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }

    const bodyBuf = Buffer.from(body, 'utf8');
    const proxyTransport = proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest;
    const proxyHost = stripBrackets(proxyUrl.hostname);
    const proxyPort = Number(effectivePort(proxyUrl));
    const targetHost = stripBrackets(targetUrl.hostname);
    const targetPort = Number(effectivePort(targetUrl));
    const proxyAuth =
      proxyUrl.username || proxyUrl.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
        : undefined;

    let settled = false;
    const activeReqs = new Set<ClientRequest>();
    const activeSockets = new Set<Duplex>();

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      for (const req of activeReqs) req.destroy();
      for (const sock of activeSockets) sock.destroy();
      reject(err);
    };
    const succeed = (res: TransportResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onAbort = () => fail(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });

    const collectResponse = (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', fail);
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        succeed({
          ok: status >= 200 && status < 300,
          status,
          bodyText: Buffer.concat(chunks).toString('utf8'),
        });
      });
    };

    if (targetUrl.protocol === 'http:') {
      const req = proxyTransport(
        {
          method: 'POST',
          hostname: proxyHost,
          port: proxyPort,
          path: targetUrl.href,
          headers: {
            ...headers,
            host: targetUrl.host,
            'content-length': String(bodyBuf.length),
            ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
          },
        },
        collectResponse,
      );
      activeReqs.add(req);
      req.on('error', fail);
      req.end(bodyBuf);
      return;
    }

    const authority = `${targetUrl.hostname}:${targetPort}`;
    const connectReq = proxyTransport({
      method: 'CONNECT',
      hostname: proxyHost,
      port: proxyPort,
      path: authority,
      headers: {
        host: authority,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
    });
    activeReqs.add(connectReq);
    connectReq.on('error', fail);
    connectReq.on('connect', (connectRes, socket, head) => {
      activeReqs.delete(connectReq);
      activeSockets.add(socket);
      socket.on('error', fail);
      if (connectRes.statusCode !== 200) {
        fail(new ProxyConnectError(connectRes.statusCode ?? 0));
        return;
      }
      if (head.length > 0) socket.unshift(head);

      const tlsSocket = tlsConnect({ socket, servername: targetHost });
      activeSockets.add(tlsSocket);
      tlsSocket.on('error', fail);

      // Supply the upgraded TLS socket via a dedicated `http.Agent` so `http.request` writes directly to the tunnel
      // without performing a local DNS lookup (`agent: false` ignores `options.createConnection` in Node).
      const tunnelAgent = new HttpAgent({ keepAlive: false });
      tunnelAgent.createConnection = () => tlsSocket;

      const req = httpRequest(
        {
          method: 'POST',
          hostname: targetHost,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: {
            ...headers,
            host: targetUrl.host,
            'content-length': String(bodyBuf.length),
          },
          agent: tunnelAgent,
        },
        collectResponse,
      );
      activeReqs.add(req);
      req.on('error', fail);
      req.end(bodyBuf);
    });
    connectReq.end();
  });
}

function networkFailureReason(error: unknown, signal: AbortSignal): string {
  if (signal.aborted || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))) {
    return 'timeout';
  }
  if (error instanceof ProxyConnectError) return `proxy_connect_${error.status}`;
  if (error && typeof error === 'object') {
    const causeCode = (error as { cause?: { code?: unknown } }).cause?.code;
    const directCode = (error as { code?: unknown }).code;
    const code = typeof causeCode === 'string' ? causeCode : typeof directCode === 'string' ? directCode : null;
    if (code && /^[A-Z0-9_]+$/.test(code)) return `network_error:${code}`;
  }
  return 'network_error';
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

  const body = JSON.stringify({
    model: req.model,
    temperature: 0,
    ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: req.systemPrompt },
      { role: 'user', content: userContent },
    ],
  });

  const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

  let response: TransportResponse;
  try {
    const targetUrl = new URL(endpoint);
    const proxyUrl = resolveProxyUrl(targetUrl);
    if (proxyUrl) {
      response = await postJsonViaProxy(targetUrl, proxyUrl, headers, body, combinedSignal);
    } else {
      const fetched = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: combinedSignal,
        body,
      });
      response = { ok: fetched.ok, status: fetched.status, bodyText: await fetched.text() };
    }
  } catch (error) {
    return { ok: false, reason: networkFailureReason(error, combinedSignal) };
  }

  if (!response.ok) {
    return { ok: false, reason: `http_${response.status}` };
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(response.bodyText);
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
