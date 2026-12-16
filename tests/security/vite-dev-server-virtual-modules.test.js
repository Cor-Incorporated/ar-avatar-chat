import { createServer } from 'vite';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const projectRoot = path.resolve(import.meta.dirname, '../..');
const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-virtual-module-'));
const browserExternalFile = path.join(outsideRoot, 'browser-external.txt');
const optionalPeerFile = path.join(outsideRoot, 'optional-peer.txt');
const executionMarker = path.join(outsideRoot, 'executed.txt');
const browserExternalCanary = 'browser-external-canary';
const optionalPeerCanary = 'optional-peer-canary';

let server;
let baseUrl;

function request(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(baseUrl + urlPath, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
  });
}

function virtualModulePath(id) {
  return `/@id/${encodeURI(id)}?import`;
}

describe('network-exposed Vite dev server virtual modules', () => {
  beforeAll(async () => {
    fs.writeFileSync(browserExternalFile, `${browserExternalCanary}\n`);
    fs.writeFileSync(optionalPeerFile, `${optionalPeerCanary}\n`);
    server = await createServer({
      configFile: path.join(projectRoot, 'vite.config.ts'),
      logLevel: 'silent',
      // README frontend startup runs `npx vite --host`, which listens beyond loopback.
      server: { host: true, port: 0, strictPort: false },
    });
    await server.listen();
    const address = server.httpServer.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  });

  it('does not disclose files outside the dev server allow list through __vite-browser-external', async () => {
    const fileUrl = `/@fs${browserExternalFile}`;
    const before = await request(fileUrl);
    expect(before.body).not.toContain(browserExternalCanary);

    const injectedId = '`);}});\n'
      + `import ${JSON.stringify(`/@fs${browserExternalFile}`)};\n`
      + 'var z=new Proxy({}, {get(_, key) {throw new Error(`';
    const injected = await request(virtualModulePath(`__vite-browser-external:${injectedId}`));
    const after = await request(fileUrl);

    expect(injected.body).not.toContain(browserExternalCanary);
    expect(after.body).not.toContain(browserExternalCanary);
  });

  it('does not disclose files outside the dev server allow list through __vite-optional-peer-dep', async () => {
    const fileUrl = `/@fs${optionalPeerFile}`;
    const before = await request(fileUrl);
    expect(before.body).not.toContain(optionalPeerCanary);

    const peerDep = '`);'
      + `import ${JSON.stringify(`/@fs${optionalPeerFile}`)};`
      + '//';
    const injected = await request(virtualModulePath(
      `__vite-optional-peer-dep:${peerDep}:parent:false`,
    ));
    const after = await request(fileUrl);

    expect(injected.body).not.toContain(optionalPeerCanary);
    expect(after.body).not.toContain(optionalPeerCanary);
  });

  it('does not evaluate request-derived Worker options in the dev server process', async () => {
    const sideEffect = 'globalThis.process.getBuiltinModule(\'node:fs\')'
      + `.writeFileSync(${JSON.stringify(executionMarker)}, 'executed')`;
    const injectedId = '`);}});\n'
      + `new Worker(new URL('./a.js', import.meta.url), (${sideEffect}, { type: 'module' }));\n`
      + 'var z=new Proxy({}, {get(_, key) {throw new Error(`';
    await request(virtualModulePath(`__vite-browser-external:${injectedId}`));

    expect(fs.existsSync(executionMarker)).toBe(false);
  });
});
