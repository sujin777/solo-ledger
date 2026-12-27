import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdir, readFile, readdir, rm, writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store.js';

const TMP = fileURLToPath(new URL('../.tmp/', import.meta.url));

const entry = (id, over = {}) => ({
  id, createdAt: 1, date: '2026-03-05', type: 'expense', amount: 100, memo: '', ...over,
});

async function tempDir(t) {
  const dir = join(TMP, `store-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('합쳐서 저장하고 같은 id는 두 번 쌓지 않는다', async (t) => {
  const file = join(await tempDir(t), 'nested', 'entries.json');
  const store = createStore(file);
  assert.deepEqual(await store.merge([]), []);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  await store.merge([entry('a')]);
  const merged = await store.merge([entry('a', { memo: '바뀜' }), entry('b', { createdAt: 2 })]);
  assert.deepEqual(merged, [entry('b', { createdAt: 2 }), entry('a')]);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { entries: merged });
  assert.deepEqual(await createStore(file).merge([]), merged);
});

test('동시에 합쳐도 빠지는 내역이 없고 임시 파일이 남지 않는다', async (t) => {
  const dir = await tempDir(t);
  const store = createStore(join(dir, 'entries.json'));
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.merge([entry(`id-${i}`)])));
  assert.equal((await store.merge([])).length, 20);
  assert.deepEqual(await readdir(dir), ['entries.json']);
});

test('하나라도 틀리면 아무것도 저장하지 않는다', async (t) => {
  const file = join(await tempDir(t), 'entries.json');
  const store = createStore(file);
  await assert.rejects(store.merge([entry('a'), entry('b', { amount: 0 })]), { code: 'INVALID_AMOUNT' });
  await assert.rejects(store.merge({}), { code: 'INVALID_ENTRY' });
  await assert.rejects(store.merge([null]), { code: 'INVALID_ENTRY' });
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('손상된 파일은 덮어쓰지 않고, 고치면 다시 동작한다', async (t) => {
  const file = join(await tempDir(t), 'entries.json');
  const store = createStore(file);
  for (const text of ['{', 'null', '{"entries":{}}', '{"entries":[{}]}']) {
    await writeFile(file, text);
    await assert.rejects(store.merge([entry('a')]), { code: 'STORE_FAILED' });
    assert.equal(await readFile(file, 'utf8'), text);
  }
  await writeFile(file, '{"entries":[]}');
  assert.equal((await store.merge([entry('a')])).length, 1);
});
