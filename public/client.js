// 기기에 내역을 보관하고 컴퓨터와 동기화한다.
import {
  mergeEntries, monthlyTotals, validateEntry, validateInput,
} from './ledger.js';

const STORAGE_KEY = 'solo-ledger';
const SYNC_TIMEOUT_MS = 10000;

function ledgerError(code, message, cause) {
  const error = new Error(message, { cause });
  error.code = code;
  return error;
}

const corrupt = (cause) => ledgerError(
  'STORAGE_CORRUPT',
  '이 기기에 저장된 가계부를 읽을 수 없습니다. 기록을 지키기 위해 덮어쓰지 않았습니다.',
  cause,
);

const storageFailed = (cause) => ledgerError(
  'STORAGE_FAILED',
  '이 기기의 저장 공간을 사용할 수 없습니다. 브라우저 설정과 남은 공간을 확인해 주세요.',
  cause,
);

export function createLedger({
  storage,
  fetch = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  randomId = () => crypto.randomUUID(),
} = {}) {
  // localStorage는 접근만으로 실패할 수 있어 쓸 때 가져온다.
  const store = () => (storage === undefined ? globalThis.localStorage : storage);
  let queue = Promise.resolve();

  function read() {
    let raw;
    try {
      raw = store().getItem(STORAGE_KEY);
    } catch (cause) {
      throw storageFailed(cause);
    }
    if (raw === null) return { entries: [], pending: [] };
    try {
      const data = JSON.parse(raw);
      if (!Array.isArray(data.entries) || !Array.isArray(data.pending)
        || !data.pending.every((id) => typeof id === 'string')) {
        throw new Error('invalid shape');
      }
      return {
        entries: mergeEntries(data.entries.map(validateEntry), []),
        pending: data.pending,
      };
    } catch (cause) {
      throw corrupt(cause);
    }
  }

  function write(data) {
    try {
      store().setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (cause) {
      throw storageFailed(cause);
    }
  }

  function view({ entries, pending }) {
    const waiting = new Set(pending);
    return {
      entries,
      monthlyTotals: monthlyTotals(entries),
      pendingCount: entries.filter((entry) => waiting.has(entry.id)).length,
    };
  }

  function list() {
    return view(read());
  }

  function add(input) {
    const valid = validateInput(input);
    const data = read();
    const entry = { id: randomId(), createdAt: now(), ...valid };
    write({
      entries: mergeEntries(data.entries, [entry]),
      pending: [...data.pending, entry.id],
    });
    return entry;
  }

  async function readServerErrorMessage(response) {
    try {
      const data = await response.json();
      const message = data?.error?.message;
      if (typeof message === 'string' && message.trim() !== '') {
        return message.trim();
      }
    } catch {
      // JSON 오류 본문이 없으면 기본 연결 불가 문구를 쓴다.
    }
    return null;
  }

  async function request(entries) {
    let serverMessage = null;
    try {
      const response = await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries }),
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (!response.ok) {
        serverMessage = await readServerErrorMessage(response);
        throw new Error(serverMessage || `HTTP ${response.status}`);
      }
      const data = await response.json();
      if (!Array.isArray(data?.entries)) throw new Error('invalid response');
      return data.entries.map(validateEntry);
    } catch (cause) {
      const error = ledgerError(
        'SYNC_FAILED',
        serverMessage || '컴퓨터에 연결할 수 없어 이 기기에 저장해 두었습니다.',
        cause,
      );
      if (serverMessage) error.serverMessage = serverMessage;
      throw error;
    }
  }

  async function runSync() {
    const sent = read().entries;
    const received = await request(sent);
    // 기다리는 동안 추가한 내역을 잃지 않도록 다시 읽는다.
    const current = read();
    const sentIds = new Set(sent.map((entry) => entry.id));
    const next = {
      entries: mergeEntries(current.entries, received),
      pending: current.pending.filter((id) => !sentIds.has(id)),
    };
    write(next);
    return view(next);
  }

  function sync() {
    const result = queue.then(runSync);
    queue = result.catch(() => {});
    return result;
  }

  return { list, add, sync };
}
