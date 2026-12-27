// 컴퓨터에서 실행하는 가계부 서버.
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createStore } from './src/store.js';

const SERVER_FILE = fileURLToPath(import.meta.url);
const ROOT = dirname(SERVER_FILE);
const PUBLIC_DIR = join(ROOT, 'public');
const DEFAULT_DATA_FILE = join(ROOT, 'data', 'entries.json');
const MAX_BODY_BYTES = 20000000;
const LINGER_MS = 2000;

const JAVASCRIPT = 'text/javascript; charset=utf-8';
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', JAVASCRIPT]],
  ['/client.js', ['client.js', JAVASCRIPT]],
  ['/ledger.js', ['ledger.js', JAVASCRIPT]],
  ['/sw.js', ['sw.js', JAVASCRIPT]],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
]);

const ENTRY_ERRORS = new Set([
  'INVALID_ENTRY', 'INVALID_DATE', 'INVALID_TYPE', 'INVALID_AMOUNT', 'INVALID_MEMO',
]);

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(text);
}

function sendError(res, status, code, message, headers) {
  sendJson(res, status, { error: { code, message } }, headers);
}

// 본문을 읽지 않은 채 답하고 연결을 닫으면 보내는 쪽이 응답 대신 ECONNRESET을 받을 수 있다.
// 본문을 읽기 전에 거절할 때는 끝까지 읽어서 버린 뒤 답한다.
async function refuse(req, res, status, code, message, headers) {
  req.resume();
  await finished(req);
  sendError(res, status, code, message, headers);
}

function isAllowedHost(header) {
  const name = (header ?? '').replace(/:\d*$/, '').toLowerCase();
  return name === 'localhost' || name === '127.0.0.1' || name.endsWith('.ts.net');
}

// 한도를 넘으면 null. 응답이 전달되도록 나머지 본문은 읽어서 버린다.
async function readBody(req) {
  let chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) chunks = [];
    else chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks);
}

function parseObject(body) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function handleSync(req, res, store) {
  if (req.method !== 'POST') {
    await refuse(req, res, 405, 'METHOD_NOT_ALLOWED', '허용되지 않는 요청 방식입니다.', { Allow: 'POST' });
    return;
  }
  const mediaType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    await refuse(req, res, 415,'UNSUPPORTED_MEDIA_TYPE', 'JSON 형식의 요청만 받을 수 있습니다.');
    return;
  }
  const body = await readBody(req);
  if (body === null) {
    sendError(res, 413, 'PAYLOAD_TOO_LARGE', '한 번에 보낸 내용이 너무 큽니다.');
    return;
  }
  const data = parseObject(body);
  if (data === null) {
    sendError(res, 400, 'INVALID_JSON', '요청 내용을 해석할 수 없습니다.');
    return;
  }
  try {
    sendJson(res, 200, { entries: await store.merge(data.entries) });
  } catch (error) {
    if (!ENTRY_ERRORS.has(error.code)) throw error;
    sendError(res, 400, error.code, error.message);
  }
}

async function handle(req, res, store) {
  if (!isAllowedHost(req.headers.host)) {
    await refuse(req, res, 403,'FORBIDDEN_HOST', '허용되지 않은 주소로 접속했습니다.');
    return;
  }
  const path = req.url.split('?')[0];
  if (path === '/api/sync') {
    await handleSync(req, res, store);
    return;
  }
  const file = req.method === 'GET' ? STATIC_FILES.get(path) : undefined;
  if (!file) {
    await refuse(req, res, 404,'NOT_FOUND', '찾는 항목이 없습니다.');
    return;
  }
  const [name, contentType] = file;
  const content = await readFile(join(PUBLIC_DIR, name));
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.length,
    'Cache-Control': 'no-cache',
  });
  res.end(content);
}

// Node는 'Connection: close' 응답을 보낸 뒤 destroySoon()으로 소켓을 바로 없앤다.
// 그때 아직 읽지 않았거나 늦게 도착한 데이터가 있으면 RST가 나가 상대가 ECONNRESET을 받을 수 있다.
// 보내는 쪽만 먼저 닫고 상대가 닫기를 기다리며, 끝내 닫지 않으면 잠시 뒤 없앤다.
function lingerOnClose(socket) {
  socket.destroySoon = () => {
    socket.end();
    const timer = setTimeout(() => socket.destroy(), LINGER_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  };
}

export function parsePort(raw) {
  const trimmed = raw === undefined || raw === null ? '' : String(raw).trim();
  if (trimmed === '') return 3000;
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

export async function checkDataFile(dataFile, logError = console.error) {
  try {
    await createStore(dataFile).merge([]);
    return true;
  } catch (error) {
    const detail = error?.cause?.message ? ` (원인: ${error.cause.message})` : '';
    logError(
      `[가계부 경고] 데이터 파일(${dataFile})을 읽을 수 없습니다.`
      + ' 파일이 손상되었을 수 있어 동기화가 실패합니다.'
      + ' 가계부는 이 파일을 덮어쓰지 않습니다. 가계부를 끄고 백업해 둔 entries.json 파일로 복원해 주세요.'
      + detail,
    );
    return false;
  }
}

export function createServer({ dataFile = DEFAULT_DATA_FILE } = {}) {
  const store = createStore(dataFile);
  // Host가 없는 요청도 직접 검사해 403으로 답한다.
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    handle(req, res, store).catch((error) => {
      // 보내는 쪽이 연결을 끊은 경우에는 답할 곳이 없다.
      if (res.destroyed) return;
      if (error?.code === 'STORE_FAILED') {
        const detail = error.cause?.message ? ` (원인: ${error.cause.message})` : '';
        console.error(
          `[가계부 오류] 데이터 파일(${dataFile})을 읽거나 저장할 수 없습니다.`
          + ' 파일이 손상되었거나 권한·저장 공간에 문제가 있을 수 있습니다.'
          + ' 가계부를 끄고 백업해 둔 entries.json 파일로 복원하거나 폴더 권한과 남은 용량을 확인해 주세요.'
          + detail,
        );
      } else {
        console.error('[가계부 오류] 요청을 처리하지 못했습니다.', error);
      }
      if (res.headersSent) res.destroy();
      else sendError(res, 500, 'INTERNAL', '컴퓨터에서 처리하지 못했습니다. 컴퓨터의 실행 창(터미널)을 확인해 주세요.');
    });
  });
  server.on('connection', lingerOnClose);
  return server;
}

function isMainModule() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(SERVER_FILE);
  } catch {
    return false;
  }
}

function start() {
  const port = parsePort(process.env.PORT);
  if (port === null) {
    console.error('PORT는 1에서 65535 사이의 숫자여야 합니다.');
    process.exitCode = 1;
    return;
  }
  const server = createServer();
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE'
      ? `${port}번 포트를 이미 사용 중입니다. 가계부가 켜져 있는지 확인하거나 PORT를 바꿔 주세요.`
      : `가계부를 시작할 수 없습니다: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`http://localhost:${server.address().port}`);
    console.log('스마트폰에서는 README.md의 Tailscale 안내를 따라 접속하세요.');
    void checkDataFile(DEFAULT_DATA_FILE);
  });
}

if (isMainModule()) start();
