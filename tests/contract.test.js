import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createServer } from '../server.js';
import { createLedger } from '../public/client.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = path.join(PROJECT_ROOT, '.tmp');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
}

function httpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { connection: 'close', ...headers };
    let bodyBuf;
    if (body !== undefined) {
      bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        reqHeaders['content-length'] = String(bodyBuf.length);
      }
    }

    let gotResponse = false;
    let settled = false;

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        gotResponse = true;
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
        res.on('end', () => {
          if (!settled) {
            settled = true;
            const raw = Buffer.concat(chunks);
            resolve({
              status: res.statusCode,
              headers: res.headers,
              raw,
              text: raw.toString('utf8'),
            });
          }
        });
      }
    );

    req.on('error', (err) => {
      if (settled || gotResponse) return;
      setTimeout(() => {
        if (!settled && !gotResponse) {
          settled = true;
          reject(err);
        }
      }, 50);
    });

    if (bodyBuf !== undefined) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

async function withServer(fn, { prefillFile } = {}) {
  const dir = path.join(TMP_ROOT, `contract-${crypto.randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  const dataFile = path.join(dir, 'entries.json');

  if (prefillFile !== undefined) {
    await fs.writeFile(dataFile, prefillFile, 'utf8');
  }

  const server = createServer({ dataFile });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address();

  try {
    await fn({ port, dataFile, dir });
  } finally {
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function assertErrorResponse(res, expectedStatus, expectedCode) {
  assert.equal(res.status, expectedStatus);
  assert.match(String(res.headers['content-type'] || ''), /^application\/json\b/i);
  const parsed = JSON.parse(res.text);
  assert.equal(typeof parsed, 'object');
  assert.notEqual(parsed, null);
  assert.equal(typeof parsed.error, 'object');
  assert.notEqual(parsed.error, null);
  assert.equal(parsed.error.code, expectedCode);
  assert.equal(typeof parsed.error.message, 'string');
  assert.ok(parsed.error.message.trim().length > 0, 'error message must be non-empty');
  assert.match(parsed.error.message, /[가-힣]/, 'error message must be in Korean');
  return parsed.error;
}

function makeEntry(overrides = {}) {
  return {
    id: 'entry-1',
    createdAt: 1700000000000,
    date: '2026-12-27',
    type: 'expense',
    amount: 12000,
    memo: '점심',
    ...overrides,
  };
}

describe('정적 파일 및 PWA 계약', () => {
  it('계약에 명시된 모든 정적 경로를 올바른 Content-Type과 Cache-Control로 제공한다', async () => {
    await withServer(async ({ port }) => {
      const expectedFiles = [
        ['/', 'text/html; charset=utf-8'],
        ['/app.js', 'text/javascript; charset=utf-8'],
        ['/client.js', 'text/javascript; charset=utf-8'],
        ['/ledger.js', 'text/javascript; charset=utf-8'],
        ['/sw.js', 'text/javascript; charset=utf-8'],
        ['/style.css', 'text/css; charset=utf-8'],
        ['/manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
        ['/icon.svg', 'image/svg+xml'],
      ];

      for (const [reqPath, contentType] of expectedFiles) {
        const res = await httpRequest(port, {
          path: reqPath,
          headers: { host: `localhost:${port}` },
        });
        assert.equal(res.status, 200, `${reqPath} should return 200`);
        assert.equal(
          String(res.headers['content-type'] || '').toLowerCase(),
          contentType,
          `${reqPath} Content-Type mismatch`
        );
        assert.equal(
          String(res.headers['cache-control'] || '').toLowerCase(),
          'no-cache',
          `${reqPath} Cache-Control mismatch`
        );
        assert.ok(res.raw.length > 0, `${reqPath} body should not be empty`);
      }

      // 쿼리 문자열은 무시한다.
      const indexWithQuery = await httpRequest(port, {
        path: '/?source=pwa&v=1',
        headers: { host: `localhost:${port}` },
      });
      assert.equal(indexWithQuery.status, 200);
      assert.match(indexWithQuery.text, /<meta[^>]+name="viewport"/i);
      assert.match(indexWithQuery.text, /href="\/style\.css"/);
      assert.match(indexWithQuery.text, /rel="manifest"[^>]+href="\/manifest\.webmanifest"/);
      assert.match(indexWithQuery.text, /rel="icon"[^>]+href="\/icon\.svg"/);
      assert.match(indexWithQuery.text, /name="theme-color"/);
      assert.match(indexWithQuery.text, /<script[^>]+type="module"[^>]+src="\/app\.js"/);
      assert.doesNotMatch(indexWithQuery.text, /https?:\/\//i);

      // manifest 내용 확인
      const manifestRes = await httpRequest(port, {
        path: '/manifest.webmanifest',
        headers: { host: `localhost:${port}` },
      });
      const manifest = JSON.parse(manifestRes.text);
      assert.equal(typeof manifest.name, 'string');
      assert.ok(manifest.name.length > 0);
      assert.equal(typeof manifest.short_name, 'string');
      assert.ok(manifest.short_name.length > 0);
      assert.equal(manifest.lang, 'ko');
      assert.equal(manifest.start_url, '/');
      assert.equal(manifest.scope, '/');
      assert.equal(manifest.display, 'standalone');
      assert.equal(typeof manifest.background_color, 'string');
      assert.equal(typeof manifest.theme_color, 'string');
      assert.deepEqual(manifest.icons, [
        { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
      ]);

      // icon.svg 크기 확인
      const iconRes = await httpRequest(port, {
        path: '/icon.svg',
        headers: { host: `localhost:${port}` },
      });
      assert.match(iconRes.text, /<svg\b/);
      assert.match(iconRes.text, /\bwidth="512"/);
      assert.match(iconRes.text, /\bheight="512"/);

      // app.js는 innerHTML을 사용하지 않는다.
      const appRes = await httpRequest(port, {
        path: '/app.js',
        headers: { host: `localhost:${port}` },
      });
      assert.doesNotMatch(appRes.text, /\binnerHTML\b/);
    });
  });

  it('목록에 없는 정적 경로나 상위 경로 접근은 404 NOT_FOUND를 반환한다', async () => {
    await withServer(async ({ port }) => {
      for (const badPath of ['/unknown.txt', '/server.js', '/package.json', '/../package.json']) {
        const res = await httpRequest(port, {
          path: badPath,
          headers: { host: `localhost:${port}` },
        });
        assertErrorResponse(res, 404, 'NOT_FOUND');
      }
    });
  });
});

describe('Host 헤더 검사 계약', () => {
  it('localhost, 127.0.0.1, .ts.net(대소문자·포트 무관)만 허용한다', async () => {
    await withServer(async ({ port }) => {
      const allowedHosts = [
        'localhost',
        `LOCALHOST:${port}`,
        '127.0.0.1',
        `127.0.0.1:${port}`,
        'my-desktop.tail1234.ts.net',
        'MY-DESKTOP.TAIL1234.TS.NET:443',
      ];

      for (const host of allowedHosts) {
        const res = await httpRequest(port, {
          path: '/',
          headers: { host },
        });
        assert.equal(res.status, 200, `Host "${host}" should be allowed`);
      }
    });
  });

  it('허용되지 않은 Host는 다른 검사보다 먼저 403 FORBIDDEN_HOST를 반환한다', async () => {
    await withServer(async ({ port }) => {
      const forbiddenHosts = [
        'evil.example.com',
        '192.168.0.10:3000',
        'evil-ts.net',
        'localhost.evil.com',
      ];

      for (const host of forbiddenHosts) {
        const res = await httpRequest(port, {
          method: 'POST',
          path: '/api/sync',
          headers: { host, 'content-type': 'text/plain' },
          body: 'not-json',
        });
        assertErrorResponse(res, 403, 'FORBIDDEN_HOST');
      }
    });
  });
});

describe('POST /api/sync 동기화·중복 없는 합치기·오류 계약', () => {
  it('빈 배열 동기화, charset 허용, 쿼리 문자열 무시, 응답 헤더를 지킨다', async () => {
    await withServer(async ({ port }) => {
      const res = await httpRequest(port, {
        method: 'POST',
        path: '/api/sync?ts=1',
        headers: {
          host: `localhost:${port}`,
          'content-type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({ entries: [] }),
      });

      assert.equal(res.status, 200);
      assert.match(
        String(res.headers['content-type'] || ''),
        /^application\/json;\s*charset=utf-8$/i
      );
      assert.equal(String(res.headers['cache-control'] || '').toLowerCase(), 'no-store');
      assert.deepEqual(JSON.parse(res.text), { entries: [] });
    });
  });

  it('같은 id는 중복 없이 기존(base) 항목을 유지하고 날짜·createdAt·id 내림차순으로 정렬한다', async () => {
    await withServer(async ({ port }) => {
      const e1 = makeEntry({
        id: 'a-1',
        createdAt: 1000,
        date: '2026-12-26',
        type: 'expense',
        amount: 12000,
        memo: '  커피  ',
      });
      const e2 = makeEntry({
        id: 'b-1',
        createdAt: 2000,
        date: '2026-12-27',
        type: 'expense',
        amount: -5000,
        memo: '환불',
      });

      const first = await httpRequest(port, {
        method: 'POST',
        path: '/api/sync',
        headers: {
          host: `localhost:${port}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ entries: [e1, e2] }),
      });
      assert.equal(first.status, 200);
      const firstBody = JSON.parse(first.text);
      assert.equal(firstBody.entries.length, 2);
      assert.equal(firstBody.entries[0].id, 'b-1');
      assert.equal(firstBody.entries[1].id, 'a-1');
      assert.equal(firstBody.entries[1].memo, '커피');

      // 같은 id(a-1)를 다른 값으로 다시 보내고, 같은 날짜·createdAt의 새 항목(b-2)을 추가한다.
      const modifiedA1 = makeEntry({
        id: 'a-1',
        createdAt: 9999,
        date: '2026-12-28',
        type: 'income',
        amount: 999999,
        memo: '바뀐 값',
      });
      const b2 = makeEntry({
        id: 'b-2',
        createdAt: 2000,
        date: '2026-12-27',
        type: 'income',
        amount: 50000,
        memo: '',
      });

      const second = await httpRequest(port, {
        method: 'POST',
        path: '/api/sync',
        headers: {
          host: `localhost:${port}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ entries: [modifiedA1, b2] }),
      });
      assert.equal(second.status, 200);
      const secondBody = JSON.parse(second.text);
      assert.deepEqual(
        secondBody.entries.map((item) => item.id),
        ['b-2', 'b-1', 'a-1']
      );
      const keptA1 = secondBody.entries.find((item) => item.id === 'a-1');
      assert.equal(keptA1.amount, 12000);
      assert.equal(keptA1.memo, '커피');

      // 같은 요청을 반복해도 결과는 동일하다.
      const repeat = await httpRequest(port, {
        method: 'POST',
        path: '/api/sync',
        headers: {
          host: `localhost:${port}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ entries: [modifiedA1, b2] }),
      });
      assert.equal(repeat.status, 200);
      assert.deepEqual(JSON.parse(repeat.text), secondBody);
    });
  });

  it('서버를 다시 열어도 저장된 내역이 유지된다', async () => {
    const dir = path.join(TMP_ROOT, `contract-persist-${crypto.randomUUID()}`);
    await fs.mkdir(dir, { recursive: true });
    const dataFile = path.join(dir, 'entries.json');

    try {
      const server1 = createServer({ dataFile });
      await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
      const port1 = server1.address().port;
      try {
        const res = await httpRequest(port1, {
          method: 'POST',
          path: '/api/sync',
          headers: { host: `localhost:${port1}`, 'content-type': 'application/json' },
          body: JSON.stringify({ entries: [makeEntry({ id: 'persist-1' })] }),
        });
        assert.equal(res.status, 200);
      } finally {
        await new Promise((resolve) => server1.close(resolve));
      }

      const server2 = createServer({ dataFile });
      await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
      const port2 = server2.address().port;
      try {
        const res = await httpRequest(port2, {
          method: 'POST',
          path: '/api/sync',
          headers: { host: `localhost:${port2}`, 'content-type': 'application/json' },
          body: JSON.stringify({ entries: [] }),
        });
        assert.equal(res.status, 200);
        const body = JSON.parse(res.text);
        assert.equal(body.entries.length, 1);
        assert.equal(body.entries[0].id, 'persist-1');
      } finally {
        await new Promise((resolve) => server2.close(resolve));
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('잘못된 메서드, Content-Type, 크기 초과, JSON 형식, 항목 검증 오류를 계약 코드로 반환한다', async () => {
    await withServer(async ({ port }) => {
      // 405 METHOD_NOT_ALLOWED
      const getSync = await httpRequest(port, {
        method: 'GET',
        path: '/api/sync',
        headers: { host: `localhost:${port}` },
      });
      assertErrorResponse(getSync, 405, 'METHOD_NOT_ALLOWED');

      // 415 UNSUPPORTED_MEDIA_TYPE (JSON 해석보다 먼저 검사)
      const badType = await httpRequest(port, {
        method: 'POST',
        path: '/api/sync',
        headers: { host: `localhost:${port}`, 'content-type': 'text/plain' },
        body: '{invalid-json',
      });
      assertErrorResponse(badType, 415, 'UNSUPPORTED_MEDIA_TYPE');

      // 413 PAYLOAD_TOO_LARGE (20,000,000바이트 초과)
      const hugeBody = Buffer.concat([
        Buffer.from('{"entries":[],"pad":"', 'utf8'),
        Buffer.alloc(20_000_000, 0x61),
        Buffer.from('"}', 'utf8'),
      ]);
      const tooLarge = await httpRequest(port, {
        method: 'POST',
        path: '/api/sync',
        headers: { host: `localhost:${port}`, 'content-type': 'application/json' },
        body: hugeBody,
      });
      assertErrorResponse(tooLarge, 413, 'PAYLOAD_TOO_LARGE');

      // 400 INVALID_JSON
      for (const badJson of ['{broken', '[]', '"text"', 'null']) {
        const res = await httpRequest(port, {
          method: 'POST',
          path: '/api/sync',
          headers: { host: `localhost:${port}`, 'content-type': 'application/json' },
          body: badJson,
        });
        assertErrorResponse(res, 400, 'INVALID_JSON');
      }

      // 400 항목 검증 오류 (하나라도 틀리면 전체 저장되지 않음)
      const invalidCases = [
        ['INVALID_ENTRY', { entries: 'not-array' }],
        ['INVALID_ENTRY', { entries: [makeEntry({ id: 'bad id with spaces' })] }],
        ['INVALID_ENTRY', { entries: [makeEntry({ createdAt: -1 })] }],
        ['INVALID_DATE', { entries: [makeEntry({ date: '2026-02-29' })] }],
        ['INVALID_TYPE', { entries: [makeEntry({ type: 'transfer' })] }],
        ['INVALID_AMOUNT', { entries: [makeEntry({ amount: 0 })] }],
        ['INVALID_AMOUNT', { entries: [makeEntry({ amount: '1000' })] }],
        ['INVALID_AMOUNT', { entries: [makeEntry({ amount: 1000000000000 })] }],
        ['INVALID_MEMO', { entries: [makeEntry({ memo: null })] }],
        ['INVALID_MEMO', { entries: [makeEntry({ memo: '가'.repeat(201) })] }],
        [
          'INVALID_AMOUNT',
          { entries: [makeEntry({ id: 'valid-1' }), makeEntry({ id: 'bad-2', amount: 0 })] },
        ],
      ];

      for (const [expectedCode, payload] of invalidCases) {
        const res = await httpRequest(port, {
          method: 'POST',
          path: '/api/sync',
          headers: { host: `localhost:${port}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assertErrorResponse(res, 400, expectedCode);
      }

      // 앞선 실패 요청에서 어떤 항목도 저장되지 않았는지 확인한다.
      const afterInvalid = await httpRequest(port, {
        method: 'POST',
        path: '/api/sync',
        headers: { host: `localhost:${port}`, 'content-type': 'application/json' },
        body: JSON.stringify({ entries: [] }),
      });
      assert.equal(afterInvalid.status, 200);
      assert.deepEqual(JSON.parse(afterInvalid.text), { entries: [] });
    });
  });

  it('데이터 파일이 손상되었으면 500 INTERNAL을 반환하고 내부 경로를 노출하지 않는다', async () => {
    await withServer(
      async ({ port, dataFile }) => {
        const res = await httpRequest(port, {
          method: 'POST',
          path: '/api/sync',
          headers: { host: `localhost:${port}`, 'content-type': 'application/json' },
          body: JSON.stringify({ entries: [] }),
        });
        const err = assertErrorResponse(res, 500, 'INTERNAL');
        assert.equal(err.message.includes(dataFile), false);
        assert.equal(err.message.includes('.tmp'), false);
      },
      { prefillFile: '{corrupt-json' }
    );
  });
});

describe('client.js와 서버의 종단간 동기화 계약', () => {
  it('두 기기가 오프라인 추가 후 동기화하면 중복 없이 합쳐지고 미전송 건수가 0이 된다', async () => {
    await withServer(async ({ port }) => {
      const makeServerFetch = () => async (url, init = {}) => {
        const extraHeaders =
          init.headers instanceof Headers
            ? Object.fromEntries(init.headers.entries())
            : init.headers || {};
        const reqPath =
          typeof url === 'string' && /^https?:\/\//i.test(url)
            ? new URL(url).pathname + new URL(url).search
            : String(url);
        const res = await httpRequest(port, {
          method: init.method || 'GET',
          path: reqPath,
          headers: { host: `localhost:${port}`, ...extraHeaders },
          body: init.body,
        });
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          headers: new Headers(res.headers),
          async json() {
            return JSON.parse(res.text);
          },
          async text() {
            return res.text;
          },
        };
      };

      let seq = 0;
      const deviceA = createLedger({
        storage: createMemoryStorage(),
        fetch: makeServerFetch(),
        now: () => 1700000000000 + ++seq,
        randomId: () => `devA-${seq}`,
      });

      deviceA.add({ date: '2026-12-27', type: 'income', amount: 100000, memo: '부수입' });
      deviceA.add({ date: '2026-12-27', type: 'expense', amount: 12000, memo: '식사' });
      deviceA.add({ date: '2026-12-27', type: 'expense', amount: -5000, memo: '환불' });

      const beforeSyncA = deviceA.list();
      assert.equal(beforeSyncA.pendingCount, 3);
      assert.deepEqual(beforeSyncA.monthlyTotals, [
        { month: '2026-12', income: 100000, expense: 7000, balance: 93000, count: 3 },
      ]);

      const syncedA = await deviceA.sync();
      assert.equal(syncedA.pendingCount, 0);
      assert.equal(syncedA.entries.length, 3);

      // 기기 B는 오프라인에서 내역을 추가한 뒤 연결되면 동기화한다.
      let online = false;
      const liveFetch = makeServerFetch();
      const deviceB = createLedger({
        storage: createMemoryStorage(),
        fetch: (url, init) => {
          if (!online) return Promise.reject(new TypeError('offline'));
          return liveFetch(url, init);
        },
        now: () => 1700000001000 + ++seq,
        randomId: () => `devB-${seq}`,
      });

      deviceB.add({ date: '2026-12-26', type: 'expense', amount: 3000, memo: '교통' });
      await assert.rejects(() => deviceB.sync(), (err) => err && err.code === 'SYNC_FAILED');
      assert.equal(deviceB.list().pendingCount, 1);

      online = true;
      const syncedB = await deviceB.sync();
      assert.equal(syncedB.pendingCount, 0);
      assert.equal(syncedB.entries.length, 4);
      assert.deepEqual(syncedB.monthlyTotals, [
        { month: '2026-12', income: 100000, expense: 10000, balance: 90000, count: 4 },
      ]);

      const syncedA2 = await deviceA.sync();
      assert.equal(syncedA2.pendingCount, 0);
      assert.equal(syncedA2.entries.length, 4);
      assert.deepEqual(syncedA2.entries, syncedB.entries);
    });
  });
});
