import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mergeEntries, monthlyTotals, sortEntries, validateEntry, validateInput,
} from '../public/ledger.js';

const input = (over = {}) => ({ date: '2026-03-05', type: 'expense', amount: 1000, ...over });
const entry = (id, over = {}) => ({ id, createdAt: 1, memo: '', ...input(), ...over });
const throwsCode = (run, code) => assert.throws(run, (error) => {
  assert.equal(error.code, code);
  assert.match(error.message, /[가-힣]/);
  return true;
});

test('올바른 입력은 메모를 다듬고 다른 필드를 버린다', () => {
  assert.deepEqual(validateInput(input({ memo: '  점심 ', extra: 1 })), {
    date: '2026-03-05', type: 'expense', amount: 1000, memo: '점심',
  });
  assert.equal(validateInput(input()).memo, '');
});

test('경계값을 받아들인다', () => {
  for (const amount of [1, -1, -5000, 999999999999, -999999999999]) {
    assert.equal(validateInput(input({ amount })).amount, amount);
  }
  for (const date of ['1900-01-01', '2024-02-29', '9999-12-31']) {
    assert.equal(validateInput(input({ date })).date, date);
  }
  assert.equal(validateInput(input({ memo: ` ${'가'.repeat(200)} ` })).memo.length, 200);
});

test('잘못된 값은 항목별 코드를 낸다', () => {
  for (const value of [null, undefined, [], 'x', 1]) {
    throwsCode(() => validateInput(value), 'INVALID_ENTRY');
  }
  for (const date of ['1899-12-31', '2025-02-29', '2026-13-01', '2026-00-10', '2026-1-1', '2026-01-01\n', 20260101]) {
    throwsCode(() => validateInput(input({ date })), 'INVALID_DATE');
  }
  throwsCode(() => validateInput(input({ type: 'other' })), 'INVALID_TYPE');
  for (const amount of [0, -0, 1.5, '100', NaN, Infinity, 1000000000000, -1000000000000]) {
    throwsCode(() => validateInput(input({ amount })), 'INVALID_AMOUNT');
  }
  for (const memo of [null, 3, '가'.repeat(201)]) {
    throwsCode(() => validateInput(input({ memo })), 'INVALID_MEMO');
  }
  throwsCode(() => validateInput({ date: 'x', type: 'x', amount: 0 }), 'INVALID_DATE');
});

test('내역은 id와 작성 시각을 먼저 검사한다', () => {
  assert.deepEqual(validateEntry({ ...entry('a'), extra: true }), entry('a'));
  for (const bad of [{ id: '' }, { id: 'a b' }, { id: 'a'.repeat(65) }, { createdAt: -1 }, { createdAt: 1.5 }]) {
    throwsCode(() => validateEntry({ ...entry('a'), date: 'x', ...bad }), 'INVALID_ENTRY');
  }
});

test('날짜, 작성 시각, id 내림차순으로 새 배열에 정렬한다', () => {
  const list = [
    entry('a'), entry('b'),
    entry('c', { createdAt: 2 }),
    entry('d', { date: '2026-04-01', createdAt: 0 }),
  ];
  assert.deepEqual(sortEntries(list).map((item) => item.id), ['d', 'c', 'b', 'a']);
  assert.equal(list[0].id, 'a');
});

test('같은 id는 먼저 있던 것만 남긴다', () => {
  const merged = mergeEntries(
    [entry('a', { memo: '원래' })],
    [entry('a', { memo: '나중' }), entry('b', { memo: '앞' }), entry('b', { memo: '뒤' })],
  );
  assert.deepEqual(merged.map((item) => [item.id, item.memo]), [['b', '앞'], ['a', '원래']]);
});

test('월별 합계는 부호를 그대로 더한다', () => {
  assert.deepEqual(monthlyTotals([
    entry('a', { amount: 12000 }),
    entry('b', { amount: -5000 }),
    entry('c', { date: '2026-04-01', type: 'income', amount: 100 }),
  ]), [
    { month: '2026-04', income: 100, expense: 0, balance: 100, count: 1 },
    { month: '2026-03', income: 0, expense: 7000, balance: -7000, count: 2 },
  ]);
  assert.deepEqual(monthlyTotals([]), []);
});
