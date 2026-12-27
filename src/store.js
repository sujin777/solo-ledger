// 컴퓨터의 데이터 파일에 내역을 합쳐 저장한다.
import { randomUUID } from 'node:crypto';
import {
  mkdir, open, readFile, rename, rm,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import { mergeEntries, validateEntry } from '../public/ledger.js';

function codedError(code, message, cause) {
  const error = new Error(message, { cause });
  error.code = code;
  return error;
}

export function createStore(dataFile) {
  let queue = Promise.resolve();

  async function load() {
    try {
      let text;
      try {
        text = await readFile(dataFile, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      const data = JSON.parse(text);
      if (!Array.isArray(data?.entries)) throw new Error('invalid shape');
      return mergeEntries(data.entries.map(validateEntry), []);
    } catch (cause) {
      throw codedError('STORE_FAILED', '저장된 가계부 파일을 읽을 수 없습니다.', cause);
    }
  }

  async function save(entries) {
    const tempFile = `${dataFile}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(dataFile), { recursive: true });
      const handle = await open(tempFile, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ entries }), 'utf8');
        try {
          await handle.sync();
        } catch (error) {
          if (error.code !== 'ERR_ACCESS_DENIED') throw error;
        }
      } finally {
        await handle.close();
      }
      await rename(tempFile, dataFile);
    } catch (cause) {
      await rm(tempFile, { force: true }).catch(() => {});
      throw codedError('STORE_FAILED', '가계부 파일을 저장할 수 없습니다.', cause);
    }
  }

  async function merge(entries) {
    if (!Array.isArray(entries)) {
      throw codedError('INVALID_ENTRY', '내역 목록의 형식이 올바르지 않습니다.');
    }
    const incoming = Array.from(entries, validateEntry);
    const result = queue.then(async () => {
      const base = await load();
      const merged = mergeEntries(base, incoming);
      if (merged.length > base.length) await save(merged);
      return merged;
    });
    queue = result.catch(() => {});
    return result;
  }

  return { merge };
}
