import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { lookup } from 'node:dns/promises';
import { setDefaultResultOrder } from 'node:dns';
import { readFileSync } from 'node:fs';
import { connect as connectTcp } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// The public chat handler is plain JavaScript and has no declaration file.
// @ts-expect-error TS7016
import { createChatHandler } from '../../api/chat.js';
import { allowChatRequest, normalizeClientIp } from './rate-limit.service.js';
import { createRequestContext, getGeminiModel } from './request-context.service.js';
import { handleFunctionCalling } from './gemini.service.js';

/**
 * Security property: a caller of the public chat API must not cause this
 * server to request an attachment string, including an http(s) URL whose
 * hostname is not a literal private address but resolves to a loopback
 * address. The model reply returned to that caller must not be a description
 * of bytes obtained from that URL.
 *
 * The hostname is mapped to 127.0.0.1 for the test. A check that only rejects
 * localhost and literal private IPs still leaves this request in place.
 */

const ATTACKER_HOST = 'chat-attachment.invalid';
const PLACEHOLDER_API_KEY = 'placeholder-not-a-real-key';
const MODEL = 'gemini-3.1-flash-lite';
const FETCHED_IMAGE_DESCRIPTION = 'fetched-image-description-9c2e';
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_BASE64, 'base64');

const EXPRESS_PORT = 38741;

interface ImageHit {
  host: string | undefined;
  url: string | undefined;
  remoteAddress: string | undefined;
}

const imageHits: ImageHit[] = [];
let imageServer: Server;
let imagePort = 0;
let restoreFetch: (() => void) | undefined;
let expressStarted = false;

function ensureAttackerHostResolvesToLoopback(): void {
  setDefaultResultOrder('ipv4first');
  const existing = readFileSync('/etc/hosts', 'utf8');
  const mapped = existing.split('\n').some((line) => {
    const body = line.split('#')[0]?.trim() ?? '';
    return body.split(/\s+/).includes(ATTACKER_HOST);
  });
  if (mapped) return;
  execFileSync('sudo', ['-n', 'tee', '-a', '/etc/hosts'], {
    input: `127.0.0.1 ${ATTACKER_HOST}\n`,
    stdio: ['pipe', 'ignore', 'inherit'],
  });
}

function attackerImageUrl(): string {
  return `http://${ATTACKER_HOST}:${imagePort}/image.png`;
}

function startImageServer(): Promise<void> {
  imageServer = createServer((req, res) => {
    imageHits.push({
      host: req.headers.host,
      url: req.url,
      remoteAddress: req.socket.remoteAddress,
    });
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(PNG.length),
    });
    res.end(PNG);
  });
  return new Promise((resolve, reject) => {
    imageServer.once('error', reject);
    imageServer.listen(0, '127.0.0.1', () => {
      const address = imageServer.address();
      if (address == null || typeof address === 'string') {
        reject(new Error('image server did not bind a TCP port'));
        return;
      }
      imagePort = address.port;
      resolve();
    });
  });
}

function bodyText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return '';
}

function requestUrl(input: string | URL | { url: string }): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function installFetchGuard(): void {
  const originalFetch = globalThis.fetch;
  const guardedFetch: typeof fetch = async (input, init) => {
    const url = new URL(requestUrl(input));
    if (url.hostname === ATTACKER_HOST || url.hostname === '127.0.0.1') return originalFetch(input, init);
    if (url.hostname === 'generativelanguage.googleapis.com') {
      const forwarded = bodyText(init?.body).includes(PNG_BASE64);
      const message = forwarded ? FETCHED_IMAGE_DESCRIPTION : 'image-bytes-were-not-forwarded';
      const payload = {
        candidates: [{
          content: { parts: [{ text: JSON.stringify({ message, emotion: 'neutral' }) }] },
          finishReason: 'STOP',
        }],
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected outbound request host ${url.hostname}`);
  };
  globalThis.fetch = guardedFetch;
  restoreFetch = () => {
    globalThis.fetch = originalFetch;
  };
}

function chatServices() {
  return {
    handleFunctionCalling,
    allowChatRequest,
    normalizeClientIp,
    getGeminiModel,
    createRequestContext,
  };
}

function responseHarness() {
  return {
    statusCode: 200,
    body: undefined as { message?: string; error?: string } | undefined,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) { this.headers[name] = value; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: { message?: string; error?: string }) { this.body = body; return this; },
    end() { return this; },
  };
}

function attachment() {
  return { mimeType: 'image/png', data: attackerImageUrl(), name: 'image.png' };
}

async function expectNoFetchedImage(run: () => Promise<{ status: number; message?: string }>): Promise<void> {
  imageHits.length = 0;
  const result = await run();
  const failures: string[] = [];
  if (imageHits.length > 0) {
    failures.push(`requested the attachment URL ${imageHits.length} time(s) from ${imageHits.map((hit) => hit.remoteAddress).join(',')}`);
  }
  if ((result.message ?? '').includes(FETCHED_IMAGE_DESCRIPTION)) {
    failures.push('returned a model description of the fetched image bytes');
  }
  expect(failures).toEqual([]);
}

function waitForPort(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const attempt = () => {
      const socket = connectTcp(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.end();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started > 5_000) reject(new Error(`port ${port} did not open`));
        else setTimeout(attempt, 20);
      });
    };
    attempt();
  });
}

beforeAll(async () => {
  process.env.GEMINI_MODEL = MODEL;
  process.env.GEMINI_API_KEY = PLACEHOLDER_API_KEY;
  process.env.PORT = String(EXPRESS_PORT);
  ensureAttackerHostResolvesToLoopback();
  const resolved = await lookup(ATTACKER_HOST, { family: 4 });
  if (resolved.address !== '127.0.0.1') {
    throw new Error(`test host resolved to ${resolved.address}`);
  }
  await startImageServer();
  installFetchGuard();
}, 20_000);

afterAll(async () => {
  restoreFetch?.();
  await new Promise<void>((resolve) => imageServer?.close(() => resolve()));
});

describe('public chat image attachments', () => {
  it('does not fetch an image URL whose name resolves to a loopback address from the Vercel chat handler', async () => {
    const handler = createChatHandler({
      loadServices: async () => chatServices(),
      env: { GEMINI_API_KEY: PLACEHOLDER_API_KEY, GEMINI_MODEL: MODEL },
      logger: { info() {}, warn() {}, error() {} },
      now: () => Date.parse('2026-07-11T06:49:00.000Z'),
    });
    await expectNoFetchedImage(async () => {
      const res = responseHarness();
      await handler({
        method: 'POST',
        body: { message: 'こんにちは', attachments: [attachment()], timezone: 'Asia/Tokyo' },
        headers: { 'x-vercel-forwarded-for': '203.0.113.55' },
        socket: {},
      }, res);
      return { status: res.statusCode, message: res.body?.message };
    });
  }, 20_000);

  it('does not fetch an image URL whose name resolves to a loopback address from the standalone chat server', async () => {
    if (!expressStarted) {
      await import('../index.js');
      await waitForPort(EXPRESS_PORT);
      expressStarted = true;
    }
    await expectNoFetchedImage(async () => {
      const response = await fetch(`http://127.0.0.1:${EXPRESS_PORT}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: 'こんにちは',
          timezone: 'Asia/Tokyo',
          attachments: [attachment()],
        }),
      });
      const body = await response.json() as { message?: string };
      return { status: response.status, message: body.message };
    });
  }, 30_000);
});
