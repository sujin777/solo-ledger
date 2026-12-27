import { createLedger } from './client.js';

const MAX_AMOUNT = 999999999999;
const AMOUNT_EMPTY_ERROR = '금액을 적어 주세요.';
const AMOUNT_FORMAT_ERROR = '금액은 숫자로 적어 주세요. 마이너스는 +/− 버튼을 누르세요.';

const ledger = createLedger();

const syncBtn = document.getElementById('sync-btn');
const storageError = document.getElementById('storage-error');
const syncStatus = document.getElementById('sync-status');
const saveStatus = document.getElementById('save-status');

const entryForm = document.getElementById('entry-form');
const amountInput = document.getElementById('amount-input');
const amountPreview = document.getElementById('amount-preview');
const signBtn = document.getElementById('sign-btn');
const dateInput = document.getElementById('date-input');
const memoInput = document.getElementById('memo-input');
const formError = document.getElementById('form-error');
const submitBtn = document.getElementById('submit-btn');

const monthlyPanel = document.getElementById('monthly-panel');
const monthlyEmpty = document.getElementById('monthly-empty');
const monthlyTable = document.getElementById('monthly-table');
const monthlyTbody = document.getElementById('monthly-tbody');

const entriesPanel = document.getElementById('entries-panel');
const entriesEmpty = document.getElementById('entries-empty');
const entriesTable = document.getElementById('entries-table');
const entriesTbody = document.getElementById('entries-tbody');

let storageReadBlocked = false;
let inFlightSyncs = 0;
let syncAgain = false;
let lastPendingCount = 0;
let lastRenderKey = null;
let lastSaveTime = 0;
let saveFeedbackTimer = null;

function getLocalToday() {
  const now = new Date();
  const y = String(now.getFullYear()).padStart(4, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

let lastAutoDate = getLocalToday();
dateInput.value = lastAutoDate;

function maybeUpdateAutoDate() {
  const today = getLocalToday();
  if (today !== lastAutoDate && dateInput.value === lastAutoDate) {
    dateInput.value = today;
    lastAutoDate = today;
  }
}

function formatAmount(n) {
  const abs = Math.abs(n).toLocaleString('ko-KR');
  return (n < 0 ? '-' : '') + abs + '원';
}

function formatMonth(monthStr) {
  const [year, month] = monthStr.split('-');
  return `${year}년 ${Number(month)}월`;
}

function formatDate(dateStr) {
  return dateStr.replaceAll('-', '.');
}

function updateSyncButtonState() {
  if (storageReadBlocked) {
    syncBtn.setAttribute('aria-disabled', 'true');
    syncBtn.textContent = '지금 동기화';
    return;
  }
  if (inFlightSyncs > 0) {
    syncBtn.setAttribute('aria-disabled', 'true');
    syncBtn.textContent = '동기화 중';
  } else {
    syncBtn.removeAttribute('aria-disabled');
    syncBtn.textContent = '지금 동기화';
  }
}

function setSyncStatusText(text) {
  if (!storageError.hidden) return;
  syncStatus.replaceChildren();
  syncStatus.textContent = text;
}

function renderSyncFailed(pendingCount, serverMessage = '') {
  if (!storageError.hidden) return;
  syncStatus.replaceChildren();
  if (serverMessage) {
    if (pendingCount > 0) {
      const line1 = document.createElement('span');
      line1.className = 'sync-status-line';
      line1.textContent = serverMessage;

      const line2 = document.createElement('span');
      line2.className = 'sync-status-pending';
      line2.textContent = `동기화 안 된 내역 ${pendingCount}건`;

      syncStatus.append(line1, line2);
    } else {
      syncStatus.textContent = serverMessage;
    }
    return;
  }
  if (pendingCount > 0) {
    const line1 = document.createElement('span');
    line1.className = 'sync-status-line';
    line1.textContent = '컴퓨터에 연결할 수 없어 이 기기에 저장해 두었습니다.';

    const line2 = document.createElement('span');
    line2.className = 'sync-status-pending';
    line2.textContent = `동기화 안 된 내역 ${pendingCount}건`;

    syncStatus.append(line1, line2);
  } else {
    syncStatus.textContent =
      '컴퓨터에 연결할 수 없어 이 기기에 저장된 내역만 보여 줍니다.';
  }
}

function showStorageError(message, blockRead) {
  storageError.textContent = message || '저장소 오류가 발생했습니다.';
  storageError.hidden = false;
  syncStatus.replaceChildren();
  syncStatus.textContent = '';

  if (blockRead) {
    storageReadBlocked = true;
    monthlyPanel.hidden = true;
    entriesPanel.hidden = true;
    submitBtn.setAttribute('aria-disabled', 'true');
    updateSyncButtonState();
  }
}

function hideStorageError() {
  storageError.textContent = '';
  storageError.hidden = true;
}

function clearFieldErrors() {
  dateInput.removeAttribute('aria-invalid');
  amountInput.removeAttribute('aria-invalid');
  memoInput.removeAttribute('aria-invalid');
}

function clearFormError() {
  clearFieldErrors();
  formError.textContent = '';
  formError.hidden = true;
}

function cancelSaveFeedback() {
  if (saveFeedbackTimer !== null) {
    clearTimeout(saveFeedbackTimer);
    saveFeedbackTimer = null;
  }
  submitBtn.textContent = '저장';
  saveStatus.textContent = '';
}

function showFormError(message, invalidField = null) {
  cancelSaveFeedback();
  clearFieldErrors();
  if (invalidField) {
    invalidField.setAttribute('aria-invalid', 'true');
  }
  formError.textContent = message;
  formError.hidden = false;
}

function updateAmountUI() {
  const raw = amountInput.value;
  const isNegative = raw.startsWith('-');
  signBtn.setAttribute('aria-pressed', isNegative ? 'true' : 'false');
  amountInput.classList.toggle('long', raw.length >= 9);

  const normalized = raw.trim().replaceAll(',', '');
  if (/^-?\d+$/.test(normalized)) {
    const num = Number(normalized);
    if (Number.isSafeInteger(num) && num !== 0 && Math.abs(num) <= MAX_AMOUNT) {
      amountPreview.textContent = formatAmount(num);
      return;
    }
  }
  amountPreview.textContent = '';
}

function renderMonthlyTotals(totals) {
  if (totals.length === 0) {
    monthlyTable.hidden = true;
    monthlyEmpty.hidden = false;
    monthlyTbody.replaceChildren();
    return;
  }

  monthlyEmpty.hidden = true;
  monthlyTable.hidden = false;

  const fragment = document.createDocumentFragment();
  for (const row of totals) {
    const tr = document.createElement('tr');

    const tdMonth = document.createElement('td');
    tdMonth.className = 'col-month';
    tdMonth.textContent = formatMonth(row.month);

    const tdIncome = document.createElement('td');
    tdIncome.className = 'col-income';
    tdIncome.dataset.label = '수입';
    const incomeSpan = document.createElement('span');
    incomeSpan.className = 'amount-value';
    incomeSpan.textContent = formatAmount(row.income);
    tdIncome.appendChild(incomeSpan);

    const tdExpense = document.createElement('td');
    tdExpense.className = 'col-expense';
    tdExpense.dataset.label = '지출';
    const expenseSpan = document.createElement('span');
    expenseSpan.className = 'amount-value';
    expenseSpan.textContent = formatAmount(row.expense);
    tdExpense.appendChild(expenseSpan);

    const tdBalance = document.createElement('td');
    tdBalance.className = row.balance < 0 ? 'col-balance negative' : 'col-balance';
    tdBalance.dataset.label = '남은 금액';
    const balanceSpan = document.createElement('span');
    balanceSpan.className = 'amount-value';
    balanceSpan.textContent = formatAmount(row.balance);
    tdBalance.appendChild(balanceSpan);

    const tdCount = document.createElement('td');
    tdCount.className = 'col-count';
    tdCount.textContent = `${row.count}건`;

    tr.append(tdMonth, tdIncome, tdExpense, tdBalance, tdCount);
    fragment.appendChild(tr);
  }

  monthlyTbody.replaceChildren(fragment);
}

function renderEntries(entries) {
  if (entries.length === 0) {
    entriesTable.hidden = true;
    entriesEmpty.hidden = false;
    entriesTbody.replaceChildren();
    return;
  }

  entriesEmpty.hidden = true;
  entriesTable.hidden = false;

  const fragment = document.createDocumentFragment();
  for (const entry of entries) {
    const tr = document.createElement('tr');

    const tdDate = document.createElement('td');
    tdDate.className = 'col-date';
    tdDate.textContent = formatDate(entry.date);

    const tdType = document.createElement('td');
    tdType.className = 'col-type';
    tdType.textContent = entry.type === 'income' ? '수입' : '지출';

    const tdAmount = document.createElement('td');
    tdAmount.className =
      entry.type === 'income' ? 'col-amount is-income' : 'col-amount is-expense';
    tdAmount.textContent = formatAmount(entry.amount);

    const tdMemo = document.createElement('td');
    tdMemo.className = 'col-memo';
    tdMemo.textContent = entry.memo || '';

    tr.append(tdDate, tdType, tdAmount, tdMemo);
    fragment.appendChild(tr);
  }

  entriesTbody.replaceChildren(fragment);
}

function renderData(data) {
  lastPendingCount = data.pendingCount;
  monthlyPanel.hidden = false;
  entriesPanel.hidden = false;
  const key = data.entries.map((entry) => entry.id).join(',');
  if (key === lastRenderKey) return;
  lastRenderKey = key;
  renderMonthlyTotals(data.monthlyTotals);
  renderEntries(data.entries);
}

function refreshFromList() {
  try {
    const data = ledger.list();
    renderData(data);
    return data;
  } catch (err) {
    if (err && (err.code === 'STORAGE_CORRUPT' || err.code === 'STORAGE_FAILED')) {
      showStorageError(err.message, true);
    } else {
      showStorageError((err && err.message) || '내역을 불러올 수 없습니다.', true);
    }
    return null;
  }
}

async function runSync() {
  if (storageReadBlocked) return;
  if (inFlightSyncs > 0) {
    syncAgain = true;
    return;
  }
  inFlightSyncs += 1;
  updateSyncButtonState();

  try {
    const data = await ledger.sync();
    hideStorageError();
    renderData(data);
    if (data.pendingCount === 0) {
      setSyncStatusText('동기화 완료');
    } else {
      setSyncStatusText(`동기화 안 된 내역 ${data.pendingCount}건`);
    }
  } catch (err) {
    if (err && err.code === 'SYNC_FAILED') {
      let pendingCount = lastPendingCount;
      try {
        const current = ledger.list();
        renderData(current);
        pendingCount = current.pendingCount;
      } catch {
        // Keep lastPendingCount if list cannot be read.
      }
      renderSyncFailed(pendingCount, err.serverMessage || '');
    } else if (err && (err.code === 'STORAGE_CORRUPT' || err.code === 'STORAGE_FAILED')) {
      showStorageError(err.message, false);
    } else {
      renderSyncFailed(lastPendingCount);
    }
  } finally {
    inFlightSyncs -= 1;
    updateSyncButtonState();
    if (syncAgain) {
      syncAgain = false;
      if (!storageReadBlocked) {
        void runSync();
      }
    }
  }
}

signBtn.addEventListener('mousedown', (event) => {
  event.preventDefault();
});

signBtn.addEventListener('click', () => {
  const current = amountInput.value;
  if (current.startsWith('-')) {
    amountInput.value = current.slice(1);
  } else {
    amountInput.value = '-' + current;
  }
  updateAmountUI();
  clearFormError();
  amountInput.focus();
  const len = amountInput.value.length;
  amountInput.setSelectionRange(len, len);
});

amountInput.addEventListener('input', () => {
  updateAmountUI();
  clearFormError();
});

amountInput.addEventListener('focus', () => {
  maybeUpdateAutoDate();
});

dateInput.addEventListener('input', clearFormError);
dateInput.addEventListener('change', clearFormError);
memoInput.addEventListener('input', clearFormError);

for (const radio of entryForm.querySelectorAll('input[name="type"]')) {
  radio.addEventListener('change', clearFormError);
}

entryForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (storageReadBlocked) return;
  if (Date.now() - lastSaveTime < 400) return;

  const trimmedAmount = amountInput.value.trim();
  if (trimmedAmount === '') {
    showFormError(AMOUNT_EMPTY_ERROR, amountInput);
    return;
  }

  const normalized = trimmedAmount.replaceAll(',', '');
  if (!/^-?\d+$/.test(normalized)) {
    showFormError(AMOUNT_FORMAT_ERROR, amountInput);
    return;
  }

  const amount = Number(normalized);
  const checkedType = entryForm.querySelector('input[name="type"]:checked');
  const type = checkedType ? checkedType.value : 'expense';
  const date = dateInput.value;
  const memo = memoInput.value;

  try {
    ledger.add({ date, type, amount, memo });
  } catch (err) {
    if (err && (err.code === 'STORAGE_CORRUPT' || err.code === 'STORAGE_FAILED')) {
      cancelSaveFeedback();
      showStorageError(err.message, false);
      return;
    }
    const fieldMap = {
      INVALID_DATE: dateInput,
      INVALID_AMOUNT: amountInput,
      INVALID_MEMO: memoInput,
    };
    const message = (err && err.message) || '입력값을 확인해 주세요.';
    showFormError(message, err ? fieldMap[err.code] : null);
    return;
  }

  lastSaveTime = Date.now();
  clearFormError();
  hideStorageError();

  amountInput.value = '';
  memoInput.value = '';
  updateAmountUI();

  const snapshot = refreshFromList();
  if (!snapshot) return;
  setSyncStatusText(`동기화 안 된 내역 ${snapshot.pendingCount}건`);

  cancelSaveFeedback();
  submitBtn.textContent = '저장했습니다';
  saveStatus.textContent = '저장했습니다';
  saveFeedbackTimer = setTimeout(() => {
    submitBtn.textContent = '저장';
    saveStatus.textContent = '';
    saveFeedbackTimer = null;
  }, 1500);

  void runSync();
});

syncBtn.addEventListener('click', () => {
  if (storageReadBlocked || inFlightSyncs > 0) return;
  void runSync();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    maybeUpdateAutoDate();
    void runSync();
  }
});

window.addEventListener('online', () => {
  void runSync();
});

if ('serviceWorker' in navigator && navigator.serviceWorker) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

const initialData = refreshFromList();
if (initialData) {
  if (initialData.pendingCount > 0) {
    setSyncStatusText(`동기화 안 된 내역 ${initialData.pendingCount}건`);
  } else {
    setSyncStatusText('');
  }
  void runSync();
}
