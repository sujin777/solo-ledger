import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdir, readFile, rm, writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDataFile, createServer, parsePort } from '../server.js';

const TMP = fileURLToPath(new URL('../.tmp/', import.meta.url));

const entry = {
  id: 'a', createdAt: 1, date: '2026-03-05', type: 'expense', amount: -5000, memo: '환불',
};

async function start(t) {
  const dir = join(TMP, `server-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  const dataFile = join(dir, 'entries.json');
  const server = createServer({ dataFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const { port } = server.address();

  const request = ({
    method = 'GET', path = '/', headers = {}, body,
  } = {}) => new Promise((resolve, reject) => {
    const length = body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) };
    const req = http.request({
      host: '127.0.0.1', port, method, path, headers: { ...length, ...headers }, agent: false,
      // Host를 직접 지정하면 빈 값이어도 Node가 기본값으로 바꾸지 않고 그대로 보낸다.
      setHost: headers.Host === undefined,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });

  const sync = (body, headers = {}) => request({
    method: 'POST',
    path: '/api/sync',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });

  return { dataFile, request, sync };
}

const assertError = (response, status, code) => {
  assert.equal(response.status, status);
  const { error } = JSON.parse(response.text);
  assert.equal(error.code, code);
  assert.match(error.message, /[가-힣]/);
};

test('동기화는 합친 전체를 돌려주고 반복해도 같다', async (t) => {
  const { sync } = await start(t);
  const first = await sync({ entries: [entry] }, { 'Content-Type': 'application/json; charset=utf-8' });
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(first.text), { entries: [entry] });
  assert.equal((await sync({ entries: [entry] })).text, first.text);
  assert.equal((await sync({ entries: [] })).text, first.text);
});

test('Host를 가장 먼저 검사한다', async (t) => {
  const { request, sync } = await start(t);
  for (const host of ['evil.example', 'localhost.evil.example', 'ts.net', 'a.ts.net.evil.example', '']) {
    assertError(await request({ path: '/nothing', headers: { Host: host } }), 403, 'FORBIDDEN_HOST');
  }
  assertError(await sync('{', { Host: 'evil.example', 'Content-Type': 'text/plain' }), 403, 'FORBIDDEN_HOST');
  for (const host of ['LocalHost:3000', '127.0.0.1', 'pc.tail1234.TS.net', 'pc.tail1234.ts.net:443']) {
    assert.equal((await sync({ entries: [] }, { Host: host })).status, 200);
  }
});

test('잘못된 요청은 정해진 오류를 낸다', async (t) => {
  const { request, sync, dataFile } = await start(t);
  assertError(await sync('{', { 'Content-Type': 'text/plain' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  for (const body of ['', '{', '[]', 'null', '1', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]) {
    assertError(await sync(body), 400, 'INVALID_JSON');
  }
  assertError(await sync({}), 400, 'INVALID_ENTRY');
  assertError(await sync({ entries: [null] }), 400, 'INVALID_ENTRY');
  for (const [field, value, code] of [
    ['date', '2026-02-30', 'INVALID_DATE'],
    ['type', 'x', 'INVALID_TYPE'],
    ['amount', 0, 'INVALID_AMOUNT'],
    ['memo', null, 'INVALID_MEMO'],
  ]) {
    assertError(await sync({ entries: [{ ...entry, [field]: value }] }), 400, code);
  }
  assertError(await request({ path: '/api/sync?x=1' }), 405, 'METHOD_NOT_ALLOWED');
  for (const path of ['/nothing', '/data/entries.json', '/../server.js', '/api']) {
    assertError(await request({ path }), 404, 'NOT_FOUND');
  }
  assertError(await request({ method: 'POST', path: '/client.js' }), 404, 'NOT_FOUND');
  // 본문이 있는 요청을 거절해도 연결이 끊기지 않고 오류 응답이 전달된다.
  const unread = Buffer.alloc(1000000, 0x20);
  assertError(await request({ method: 'PUT', path: '/api/sync', body: unread }), 405, 'METHOD_NOT_ALLOWED');
  assertError(await request({ method: 'POST', path: '/nothing', body: unread }), 404, 'NOT_FOUND');
  await assert.rejects(readFile(dataFile), { code: 'ENOENT' });
});

test('너무 큰 본문은 413', async (t) => {
  const { sync } = await start(t);
  assertError(await sync(Buffer.alloc(20000001, 0x20)), 413, 'PAYLOAD_TOO_LARGE');
});

test('손상된 파일은 500이고 내부 경로를 알리지 않는다', async (t) => {
  const { sync, dataFile } = await start(t);
  await writeFile(dataFile, 'broken');
  const logs = [];
  t.mock.method(console, 'error', (...args) => { logs.push(args.join(' ')); });
  const response = await sync({ entries: [entry] });
  assertError(response, 500, 'INTERNAL');
  assert.ok(!response.text.includes('entries.json'));
  assert.ok(!response.text.includes(dataFile));
  assert.match(JSON.parse(response.text).error.message, /터미널/);
  assert.ok(logs.some((line) => line.includes(dataFile) && line.includes('백업')));
  assert.equal(await readFile(dataFile, 'utf8'), 'broken');
});

test('PORT는 공백을 정리하고 1~65535 범위만 허용한다', () => {
  assert.equal(parsePort(undefined), 3000);
  assert.equal(parsePort(''), 3000);
  assert.equal(parsePort('   '), 3000);
  assert.equal(parsePort(' 3001 '), 3001);
  assert.equal(parsePort('1'), 1);
  assert.equal(parsePort('65535'), 65535);
  for (const bad of ['0', ' 0 ', '-1', '65536', 'abc', '3000.5', '1e3']) {
    assert.equal(parsePort(bad), null);
  }
});

test('시작 시 데이터 파일 손상 여부를 미리 확인해 경고한다', async (t) => {
  const dir = join(TMP, `server-check-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataFile = join(dir, 'entries.json');

  const logs = [];
  const logError = (...args) => { logs.push(args.join(' ')); };

  assert.equal(await checkDataFile(dataFile, logError), true);
  assert.equal(logs.length, 0);
  await assert.rejects(readFile(dataFile), { code: 'ENOENT' });

  await writeFile(dataFile, JSON.stringify({ entries: [entry] }));
  assert.equal(await checkDataFile(dataFile, logError), true);
  assert.equal(logs.length, 0);

  await writeFile(dataFile, 'broken');
  assert.equal(await checkDataFile(dataFile, logError), false);
  assert.ok(logs.some((line) => line.includes(dataFile) && line.includes('백업')));
  assert.equal(await readFile(dataFile, 'utf8'), 'broken');
});

test('core의 정적 파일을 제공한다', async (t) => {
  const { request } = await start(t);
  for (const path of ['/client.js', '/ledger.js?v=1']) {
    const response = await request({ path });
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(response.headers['cache-control'], 'no-cache');
    assert.match(response.text, /export function/);
  }
});
