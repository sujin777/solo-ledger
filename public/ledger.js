// 브라우저와 Node 양쪽에서 쓰는 순수 함수 모음.

const MAX_AMOUNT = 999999999999;
const MAX_MEMO_LENGTH = 200;
const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRealDate(value) {
  if (typeof value !== 'string') return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  if (year < 1900) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

export function validateInput(input) {
  if (!isObject(input)) fail('INVALID_ENTRY', '내역 형식이 올바르지 않습니다.');
  const { date, type, amount, memo } = input;
  if (!isRealDate(date)) {
    fail('INVALID_DATE', '날짜를 확인해 주세요. 1900년 이후의 실제 있는 날짜여야 합니다.');
  }
  if (type !== 'income' && type !== 'expense') {
    fail('INVALID_TYPE', '수입과 지출 중 하나를 골라 주세요.');
  }
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > MAX_AMOUNT) {
    fail('INVALID_AMOUNT', '금액은 0이 아닌 정수이고 999,999,999,999원을 넘을 수 없습니다.');
  }
  if (memo !== undefined && typeof memo !== 'string') {
    fail('INVALID_MEMO', '메모는 글자로 적어 주세요.');
  }
  const trimmed = memo === undefined ? '' : memo.trim();
  if (trimmed.length > MAX_MEMO_LENGTH) {
    fail('INVALID_MEMO', '메모는 200자까지 적을 수 있습니다.');
  }
  return { date, type, amount, memo: trimmed };
}

export function validateEntry(entry) {
  if (!isObject(entry)) fail('INVALID_ENTRY', '내역 형식이 올바르지 않습니다.');
  const { id, createdAt } = entry;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    fail('INVALID_ENTRY', '내역의 식별값이 올바르지 않습니다.');
  }
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    fail('INVALID_ENTRY', '내역의 작성 시각이 올바르지 않습니다.');
  }
  return { id, createdAt, ...validateInput(entry) };
}

const descending = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

export function sortEntries(entries) {
  return [...entries].sort((a, b) =>
    descending(a.date, b.date)
    || descending(a.createdAt, b.createdAt)
    || descending(a.id, b.id));
}

export function mergeEntries(base, incoming) {
  const byId = new Map();
  for (const list of [base, incoming]) {
    for (const entry of list) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
  }
  return sortEntries([...byId.values()]);
}

export function monthlyTotals(entries) {
  const months = new Map();
  for (const { date, type, amount } of entries) {
    const month = date.slice(0, 7);
    let total = months.get(month);
    if (!total) {
      total = { month, income: 0, expense: 0, balance: 0, count: 0 };
      months.set(month, total);
    }
    total[type] += amount;
    total.balance = total.income - total.expense;
    total.count += 1;
  }
  return [...months.values()].sort((a, b) => descending(a.month, b.month));
}
