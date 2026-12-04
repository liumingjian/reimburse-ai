import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// Reusable local loopback fake OpenAI-compatible HTTP server (`POST /v1/chat/completions`) for recognition tests,
// server scenario tests, and Playwright E2E tests (#482, #483, #484, #485, #486).
// Pure Node `node:http` with zero app/DB imports so E2E specs can import it directly and `main.ts` never bundles it.

export type OpenAiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: string } };

export type OpenAiChatMessage = {
  role: string;
  content: string | OpenAiContentPart[];
};

export type OpenAiChatRequestBody = {
  model?: string;
  messages?: OpenAiChatMessage[];
  temperature?: number;
  response_format?: { type?: string };
  [key: string]: unknown;
};

export type RecordedOpenAiRequest = {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  body: OpenAiChatRequestBody;
  model: string;
  messages: OpenAiChatMessage[];
  receivedAt: number;
};

export type FakeOpenAiResponse =
  | { content: string | Record<string, unknown>; status?: number; delayMs?: number; model?: string; headers?: Record<string, string> }
  | { json: unknown; status?: number; delayMs?: number; headers?: Record<string, string> }
  | { text: string; status?: number; delayMs?: number; headers?: Record<string, string> }
  | { hang: true };

export type FakeOpenAiHandler = (
  request: RecordedOpenAiRequest,
  index: number,
) => FakeOpenAiResponse | Promise<FakeOpenAiResponse>;

export type FakeOpenAiServer = {
  url: string;
  baseUrl: string;
  requests: RecordedOpenAiRequest[];
  readonly inFlight: number;
  readonly maxInFlight: number;
  setHandler(handler: FakeOpenAiHandler): void;
  enqueue(...items: (FakeOpenAiResponse | FakeOpenAiHandler)[]): void;
  reset(): void;
  close(): Promise<void>;
};

const DEFAULT_HANDLER: FakeOpenAiHandler = () => ({ content: { kind: 'unknown' } });

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function waitAbortable(ms: number, req: IncomingMessage, closing: Set<() => void>): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (completed: boolean) => {
      clearTimeout(timer);
      req.off('close', onAbort);
      closing.delete(onClose);
      resolve(completed);
    };
    const onAbort = () => done(false);
    const onClose = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    timer.unref();
    req.once('close', onAbort);
    closing.add(onClose);
  });
}

function waitForever(req: IncomingMessage, closing: Set<() => void>): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      req.off('close', done);
      closing.delete(done);
      resolve();
    };
    req.once('close', done);
    closing.add(done);
  });
}

export async function startFakeOpenAiServer(initialHandler: FakeOpenAiHandler = DEFAULT_HANDLER): Promise<FakeOpenAiServer> {
  let handler: FakeOpenAiHandler = initialHandler;
  const queue: (FakeOpenAiResponse | FakeOpenAiHandler)[] = [];
  const requests: RecordedOpenAiRequest[] = [];
  const closing = new Set<() => void>();
  let inFlight = 0;
  let maxInFlight = 0;
  let seq = 0;

  const sendJson = (res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
    res.end(JSON.stringify(payload));
  };

  const server: Server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (method !== 'POST' || (path !== '/v1/chat/completions' && path !== '/chat/completions')) {
      sendJson(res, 404, { error: { message: `not found: ${method} ${path}` } });
      return;
    }

    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;

    try {
      const rawBody = await readBody(req);
      let body: OpenAiChatRequestBody = {};
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (parsed && typeof parsed === 'object') body = parsed as OpenAiChatRequestBody;
      } catch {
        sendJson(res, 400, { error: { message: 'invalid json body' } });
        return;
      }

      const index = requests.length;
      const recorded: RecordedOpenAiRequest = {
        method,
        path,
        headers: { ...req.headers },
        rawBody,
        body,
        model: typeof body.model === 'string' ? body.model : '',
        messages: Array.isArray(body.messages) ? body.messages : [],
        receivedAt: Date.now(),
      };
      requests.push(recorded);

      const next = queue.shift();
      const response =
        next !== undefined
          ? typeof next === 'function'
            ? await next(recorded, index)
            : next
          : await handler(recorded, index);

      if ('hang' in response) {
        await waitForever(req, closing);
        return;
      }

      if (response.delayMs && response.delayMs > 0) {
        const completed = await waitAbortable(response.delayMs, req, closing);
        if (!completed) return;
      }

      if ('text' in response) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(response.status ?? 200, { 'content-type': 'text/plain; charset=utf-8', ...response.headers });
          res.end(response.text);
        }
        return;
      }

      if ('json' in response) {
        sendJson(res, response.status ?? 200, response.json, response.headers);
        return;
      }

      seq += 1;
      const content = typeof response.content === 'string' ? response.content : JSON.stringify(response.content);
      sendJson(
        res,
        response.status ?? 200,
        {
          id: `chatcmpl-fake-${seq}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: response.model ?? recorded.model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        },
        response.headers,
      );
    } catch (error) {
      sendJson(res, 500, { error: { message: error instanceof Error ? error.message : String(error) } });
    } finally {
      inFlight -= 1;
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  const baseUrl = `${url}/v1`;

  return {
    url,
    baseUrl,
    requests,
    get inFlight() {
      return inFlight;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    setHandler(next) {
      handler = next;
    },
    enqueue(...items) {
      queue.push(...items);
    },
    reset() {
      requests.length = 0;
      queue.length = 0;
      maxInFlight = inFlight;
    },
    async close() {
      for (const wake of [...closing]) wake();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
