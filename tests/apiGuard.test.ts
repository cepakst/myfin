import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// paths.ts reads the environment on import, so the server is imported after it is isolated
const dir = mkdtempSync(join(tmpdir(), 'myfin-guard-'));
let app: Awaited<ReturnType<typeof import('../src/server/app.js').createServer>>['app'];

beforeAll(async () => {
  vi.stubEnv('MYFIN_DATA', join(dir, 'data'));
  vi.stubEnv('MYFIN_EXPORTS', join(dir, 'exports'));
  ({ app } = await (await import('../src/server/app.js')).createServer());
});
afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('local API guard', () => {
  // the router decodes the path, so an encoded form reaches the same handler
  for (const prefix of ['/api', '/%61pi', '/ap%69']) {
    it(`${prefix}: local requests pass`, async () => {
      expect((await app.inject({ url: `${prefix}/settings`, headers: { host: '127.0.0.1:5174' } })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: `${prefix}/import/cancel`, headers: { host: 'localhost:5174', origin: 'http://localhost:5174' }, payload: {} })).statusCode).toBe(200);
    });

    it(`${prefix}: a foreign Host (DNS rebinding) is rejected`, async () => {
      expect((await app.inject({ url: `${prefix}/settings`, headers: { host: 'evil.example:5174' } })).statusCode).toBe(403);
    });

    it(`${prefix}: cross-site writes are rejected`, async () => {
      for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }]) {
        const r = await app.inject({ method: 'POST', url: `${prefix}/import/cancel`, headers: { host: '127.0.0.1:5174', ...headers }, payload: {} });
        expect(r.statusCode).toBe(403);
      }
    });
  }
});
