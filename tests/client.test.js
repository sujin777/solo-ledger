import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLedger } from '../public/client.js';

const input = { date: '2026-03-05', type: 'expense', amount: 1000 };
const remote = {
  id: 'remote', createdAt: 5, date: '2026-03-06', type: 'income', amount: 200, memo: '',
};

function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
  };
}

const reply = (entries) => ({ ok: true, status: 200, json: async () => ({ entries }) });
const echo = async (url, options) => reply(JSON.parse(options.body).entries);

function setup(fetch = echo, storage = fakeStorage()) {
  let count = 0;
  const ledger = createLedger({
    storage, fetch, now: () => 10, randomId: () => `id-${count += 1}`,
  });
  return { ledger, storage };
}

test('추가하면 네트워크 없이 저장하고 미전송으로 센다', () => {
  const { ledger, storage } = setup(() => assert.fail('fetch를 부르면 안 됨'));
  const added = ledger.add(input);
  assert.deepEqual(added, { id: 'id-1', createdAt: 10, ...input, memo: '' });
  assert.equal(ledger.list().pendingCount, 1);
  assert.deepEqual(JSON.parse(storage.map.get('solo-ledger')), { entries: [added], pending: ['id-1'] });
  assert.throws(() => ledger.add({ ...input, amount: 0 }), { code: 'INVALID_AMOUNT' });
  assert.equal(ledger.list().entries.length, 1);
});

test('동기화하면 양쪽 내역을 합치고 중복되지 않는다', async () => {
  const calls = [];
  const { ledger } = setup(async (url, options) => {
    calls.push({ url, options });
    return reply([...JSON.parse(options.body).entries.filter((item) => item.id !== 'remote'), remote]);
  });
  ledger.add(input);
  await ledger.sync();
  const result = await ledger.sync();
  assert.deepEqual(result.entries.map((item) => item.id), ['remote', 'id-1']);
  assert.equal(result.pendingCount, 0);
  assert.equal(result.monthlyTotals[0].balance, -800);
  assert.equal(calls[0].url, '/api/sync');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
});

test('실패하면 저장 내용을 바꾸지 않는다', async () => {
  const failures = [
    async () => { throw new TypeError('offline'); },
    async () => { throw new DOMException('timeout', 'TimeoutError'); },
    async () => ({ ok: false, status: 500, json: async () => ({ entries: [] }) }),
    async () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } }),
    async () => ({ ok: true, json: async () => null }),
    async () => reply([remote, { id: 'bad' }]),
  ];
  for (const fetch of failures) {
    const { ledger, storage } = setup(fetch);
    ledger.add(input);
    const before = storage.map.get('solo-ledger');
    await assert.rejects(ledger.sync(), { code: 'SYNC_FAILED' });
    assert.equal(storage.map.get('solo-ledger'), before);
  }
});

test('서버 오류 응답의 메시지를 SYNC_FAILED에 담아 전달한다', async () => {
  const serverMessage = '컴퓨터에서 처리하지 못했습니다. 컴퓨터의 실행 창(터미널)을 확인해 주세요.';
  const { ledger, storage } = setup(async () => ({
    ok: false,
    status: 500,
    json: async () => ({ error: { code: 'INTERNAL', message: serverMessage } }),
  }));
  ledger.add(input);
  const before = storage.map.get('solo-ledger');
  await assert.rejects(ledger.sync(), (err) => {
    assert.equal(err.code, 'SYNC_FAILED');
    assert.equal(err.message, serverMessage);
    assert.equal(err.serverMessage, serverMessage);
    return true;
  });
  assert.equal(storage.map.get('solo-ledger'), before);

  const nonJson = setup(async () => ({
    ok: false,
    status: 502,
    json: async () => { throw new SyntaxError('not json'); },
  }));
  nonJson.ledger.add(input);
  await assert.rejects(nonJson.ledger.sync(), (err) => {
    assert.equal(err.code, 'SYNC_FAILED');
    assert.equal(err.message, '컴퓨터에 연결할 수 없어 이 기기에 저장해 두었습니다.');
    assert.equal(err.serverMessage, undefined);
    return true;
  });
});

test('동기화 중에 추가한 내역은 남고 미전송으로 남는다', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { ledger } = setup(async (url, options) => {
    await gate;
    return echo(url, options);
  });
  ledger.add(input);
  const syncing = ledger.sync();
  await new Promise((resolve) => setImmediate(resolve));
  ledger.add(input);
  release();
  const result = await syncing;
  assert.equal(result.entries.length, 2);
  assert.equal(result.pendingCount, 1);
});

test('동시에 부른 동기화는 앞의 것이 실패해도 차례로 실행한다', async () => {
  let active = 0;
  let most = 0;
  let calls = 0;
  const { ledger } = setup(async (url, options) => {
    calls += 1;
    const call = calls;
    active += 1;
    most = Math.max(most, active);
    await new Promise((resolve) => setImmediate(resolve));
    active -= 1;
    if (call === 1) throw new TypeError('offline');
    return echo(url, options);
  });
  ledger.add(input);
  const first = assert.rejects(ledger.sync(), { code: 'SYNC_FAILED' });
  const second = ledger.sync();
  await first;
  assert.equal((await second).pendingCount, 0);
  assert.equal(most, 1);
});

test('손상된 저장값은 덮어쓰지 않는다', async () => {
  for (const raw of ['{', 'null', '[]', '{"entries":[]}', '{"entries":[{}],"pending":[]}', '{"entries":[],"pending":[1]}']) {
    const { ledger, storage } = setup();
    storage.map.set('solo-ledger', raw);
    assert.throws(() => ledger.list(), { code: 'STORAGE_CORRUPT' });
    assert.throws(() => ledger.add(input), { code: 'STORAGE_CORRUPT' });
    await assert.rejects(ledger.sync(), { code: 'STORAGE_CORRUPT' });
    assert.equal(storage.map.get('solo-ledger'), raw);
  }
});

test('저장소를 읽거나 쓸 수 없으면 STORAGE_FAILED', async () => {
  const broken = () => { throw new Error('denied'); };
  const unreadable = setup(echo, { getItem: broken, setItem: broken }).ledger;
  assert.throws(() => unreadable.list(), { code: 'STORAGE_FAILED' });
  await assert.rejects(unreadable.sync(), { code: 'STORAGE_FAILED' });
  const full = setup(echo, { getItem: () => null, setItem: broken }).ledger;
  assert.throws(() => full.add(input), { code: 'STORAGE_FAILED' });
  await assert.rejects(full.sync(), { code: 'STORAGE_FAILED' });
});
