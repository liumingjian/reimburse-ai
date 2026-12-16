import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { requestChatJson, resolveProxyUrl } from './llm-client';
import type { LlmConfig } from './llm-config';
import { startFakeOpenAiServer, type FakeOpenAiServer } from './testing/fake-openai';

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'] as const;

type EnvSnapshot = Partial<Record<(typeof PROXY_ENV_KEYS)[number], string | undefined>>;

function saveProxyEnv(): EnvSnapshot {
  const snap: EnvSnapshot = {};
  for (const key of PROXY_ENV_KEYS) snap[key] = process.env[key];
  return snap;
}

function restoreProxyEnv(snap: EnvSnapshot): void {
  for (const key of PROXY_ENV_KEYS) {
    const val = snap[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
}

function clearProxyEnv(): void {
  for (const key of PROXY_ENV_KEYS) delete process.env[key];
}

function configFor(baseUrl: string, timeoutMs = 5_000): LlmConfig {
  return {
    baseUrl,
    apiKey: 'test-key',
    textModel: 'fake-text',
    visionModel: 'fake-vision',
    timeoutMs,
    concurrency: 3,
  };
}

describe('resolveProxyUrl', () => {
  it('picks protocol-specific proxy env vars and falls back to ALL_PROXY', () => {
    const httpsTarget = new URL('https://api.example.com/chat/completions');
    const httpTarget = new URL('http://api.example.com/chat/completions');

    expect(resolveProxyUrl(httpsTarget, { https_proxy: 'http://127.0.0.1:7897' })?.href).toBe('http://127.0.0.1:7897/');
    expect(resolveProxyUrl(httpsTarget, { HTTPS_PROXY: 'http://127.0.0.1:8080', https_proxy: 'http://127.0.0.1:7897' })?.href).toBe(
      'http://127.0.0.1:8080/',
    );
    expect(resolveProxyUrl(httpTarget, { http_proxy: 'http://127.0.0.1:7897' })?.href).toBe('http://127.0.0.1:7897/');
    expect(resolveProxyUrl(httpsTarget, { ALL_PROXY: 'http://127.0.0.1:7897' })?.href).toBe('http://127.0.0.1:7897/');
    // Unsupported schemes (e.g. socks5) are ignored safely rather than throwing.
    expect(resolveProxyUrl(httpsTarget, { https_proxy: 'socks5://127.0.0.1:7897' })).toBeNull();
  });

  it('respects NO_PROXY / no_proxy exact hosts, domain suffixes, ports, IPv6, and wildcard', () => {
    const envBase = { https_proxy: 'http://127.0.0.1:7897', http_proxy: 'http://127.0.0.1:7897' };

    expect(resolveProxyUrl(new URL('http://127.0.0.1:4319/v1/chat/completions'), { ...envBase, no_proxy: 'localhost,127.0.0.1,::1' })).toBeNull();
    expect(resolveProxyUrl(new URL('http://[::1]:4319/v1/chat/completions'), { ...envBase, no_proxy: '::1' })).toBeNull();
    expect(resolveProxyUrl(new URL('https://api.example.com/v1'), { ...envBase, NO_PROXY: '.example.com' })).toBeNull();
    expect(resolveProxyUrl(new URL('https://example.com/v1'), { ...envBase, NO_PROXY: '.example.com' })).toBeNull();
    expect(resolveProxyUrl(new URL('https://api.example.com/v1'), { ...envBase, NO_PROXY: 'example.com' })).toBeNull();
    // Must not falsely match partial domain suffix ("badexample.com").
    expect(resolveProxyUrl(new URL('https://badexample.com/v1'), { ...envBase, NO_PROXY: 'example.com' })?.href).toBe('http://127.0.0.1:7897/');
    // Port-scoped NO_PROXY entry matches only that port.
    expect(resolveProxyUrl(new URL('https://api.example.com:8443/v1'), { ...envBase, NO_PROXY: 'api.example.com:8443' })).toBeNull();
    expect(resolveProxyUrl(new URL('https://api.example.com:443/v1'), { ...envBase, NO_PROXY: 'api.example.com:8443' })?.href).toBe(
      'http://127.0.0.1:7897/',
    );
    expect(resolveProxyUrl(new URL('https://anything.test/v1'), { ...envBase, NO_PROXY: '*' })).toBeNull();
  });
});

describe('requestChatJson proxy support', () => {
  const savedEnv = saveProxyEnv();
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    restoreProxyEnv(savedEnv);
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startOpenAi(): Promise<FakeOpenAiServer> {
    const server = await startFakeOpenAiServer(() => ({
      content: { kind: 'hotel_folio', checkIn: { value: '2026-08-09', quote: '2026-08-09' } },
    }));
    cleanups.push(() => server.close());
    return server;
  }

  it('routes HTTP LLM requests through HTTP_PROXY when target is not in NO_PROXY', async () => {
    const upstream = await startOpenAi();
    const proxiedUrls: string[] = [];

    const proxy = createServer((req: IncomingMessage, res: ServerResponse) => {
      proxiedUrls.push(req.url ?? '');
      const target = new URL(req.url!);
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const fwd = httpRequest(
          {
            method: req.method,
            hostname: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            headers: {
              'content-type': req.headers['content-type'] ?? 'application/json',
              authorization: req.headers['authorization'] ?? '',
              'content-length': String(body.length),
            },
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        fwd.end(body);
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
    const proxyPort = (proxy.address() as AddressInfo).port;

    clearProxyEnv();
    process.env['http_proxy'] = `http://127.0.0.1:${proxyPort}`;
    process.env['no_proxy'] = 'other.local';

    const result = await requestChatJson(configFor(upstream.baseUrl), {
      model: 'fake-text',
      systemPrompt: 'system',
      userText: 'user',
    });

    expect(result).toEqual({ ok: true, data: { kind: 'hotel_folio', checkIn: { value: '2026-08-09', quote: '2026-08-09' } } });
    expect(proxiedUrls).toEqual([`${upstream.baseUrl}/chat/completions`]);
    expect(upstream.requests).toHaveLength(1);
  });

  it('bypasses HTTP_PROXY when target host matches NO_PROXY', async () => {
    const upstream = await startOpenAi();
    let proxyHits = 0;

    const proxy = createServer((_req, res) => {
      proxyHits += 1;
      res.writeHead(500).end();
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
    const proxyPort = (proxy.address() as AddressInfo).port;

    clearProxyEnv();
    process.env['http_proxy'] = `http://127.0.0.1:${proxyPort}`;
    process.env['no_proxy'] = 'localhost,127.0.0.1';

    const result = await requestChatJson(configFor(upstream.baseUrl), {
      model: 'fake-text',
      systemPrompt: 'system',
      userText: 'user',
    });

    expect(result.ok).toBe(true);
    expect(proxyHits).toBe(0);
    expect(upstream.requests).toHaveLength(1);
  });

  it('establishes HTTP CONNECT tunnel with Proxy-Authorization for HTTPS endpoints via HTTPS_PROXY', async () => {
    const seenConnects: Array<{ url: string; proxyAuth: string | undefined }> = [];

    const proxy = createServer((_req, res) => {
      res.writeHead(405).end();
    });
    proxy.on('connect', (req, socket) => {
      seenConnects.push({
        url: req.url ?? '',
        proxyAuth: typeof req.headers['proxy-authorization'] === 'string' ? req.headers['proxy-authorization'] : undefined,
      });
      socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      socket.end();
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
    const proxyPort = (proxy.address() as AddressInfo).port;

    clearProxyEnv();
    process.env['https_proxy'] = `http://alice:s3cr3t@127.0.0.1:${proxyPort}`;
    process.env['no_proxy'] = 'localhost,127.0.0.1';

    const result = await requestChatJson(configFor('https://llm-proxy-test.invalid:8443'), {
      model: 'fake-text',
      systemPrompt: 'system',
      userText: 'user',
    });

    expect(result).toEqual({ ok: false, reason: 'proxy_connect_502' });
    expect(seenConnects).toEqual([
      {
        url: 'llm-proxy-test.invalid:8443',
        proxyAuth: `Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`,
      },
    ]);
  });

  it('completes TLS handshake over HTTP CONNECT 200 tunnel with SNI and without local DNS lookup', async () => {
    const seenSni: string[] = [];
    // Local TLS endpoint that captures SNI from the ClientHello and aborts cleanly so no external cert/DNS is needed.
    const tlsTarget = createTlsServer({
      SNICallback(servername, cb) {
        seenSni.push(servername);
        cb(new Error('test_sni_captured'));
      },
    });
    await new Promise<void>((resolve) => tlsTarget.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => tlsTarget.close(() => resolve())));
    const tlsPort = (tlsTarget.address() as AddressInfo).port;

    const proxy = createServer((_req, res) => res.writeHead(405).end());
    proxy.on('connect', (_req, clientSocket, head) => {
      const upstream = netConnect(tlsPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
    const proxyPort = (proxy.address() as AddressInfo).port;

    clearProxyEnv();
    process.env['https_proxy'] = `http://127.0.0.1:${proxyPort}`;
    process.env['no_proxy'] = 'localhost,127.0.0.1';

    // RFC 2606 `.invalid` host guarantees any accidental local DNS lookup would fail with ENOTFOUND instead of SNI.
    const result = await requestChatJson(configFor('https://llm-tunnel.invalid:8443', 3_000), {
      model: 'fake-text',
      systemPrompt: 'system',
      userText: 'user',
    });

    expect(seenSni).toEqual(['llm-tunnel.invalid']);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.reason).not.toBe('timeout');
    expect(result.ok ? '' : result.reason).not.toContain('ENOTFOUND');
  });

  it('aborts a hanging proxy request cleanly on timeout without hanging sockets', async () => {
    const sockets = new Set<import('node:net').Socket>();
    const proxy = createServer((_req, _res) => {
      // Intentionally never respond.
    });
    proxy.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of sockets) s.destroy();
          proxy.close(() => resolve());
        }),
    );
    const proxyPort = (proxy.address() as AddressInfo).port;

    clearProxyEnv();
    process.env['http_proxy'] = `http://127.0.0.1:${proxyPort}`;

    const t0 = Date.now();
    const result = await requestChatJson(configFor('http://127.0.0.1:9', 150), {
      model: 'fake-text',
      systemPrompt: 'system',
      userText: 'user',
    });

    expect(result).toEqual({ ok: false, reason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('sends reasoning_effort only when configured on LlmConfig', async () => {
    clearProxyEnv();
    const seenBodies: Record<string, unknown>[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seenBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

    const withoutEffort = await requestChatJson(configFor(baseUrl), { model: 'm1', systemPrompt: 's', userText: 'u' });
    const withEffort = await requestChatJson({ ...configFor(baseUrl), reasoningEffort: 'high' }, { model: 'm1', systemPrompt: 's', userText: 'u' });

    expect(withoutEffort).toEqual({ ok: true, data: { ok: true } });
    expect(withEffort).toEqual({ ok: true, data: { ok: true } });
    expect(seenBodies[0]).not.toHaveProperty('reasoning_effort');
    expect(seenBodies[1]).toMatchObject({ model: 'm1', reasoning_effort: 'high' });
  });
});
