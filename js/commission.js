/**
 * commission.js
 * 外部営業担当マージン（紹介手数料・業務委託報酬）支払明細管理 & 財務会計連動 & A4支払い明細書出力
 */

const COMMISSION_EXPENSE_ACCOUNTS = {
  '619': '外注費',
  '611': '支払手数料'
};

const COMMISSION_PAYMENT_ACCOUNTS = {
  '102': '普通預金',
  '101': '現金',
  '212': '未払金'
};

const COMMISSION_DEFAULT_RATE = 7;
const COMMISSION_DEFAULT_FIXED_DP5000 = 20000;

let commissionInitialized = false;
let currentCommissionRecord = null;
let editingAgentId = null;
let invoicePickerLineMap = new Map();
let invoicePickerOrderedKeys = [];

// --------------------------------------------------------------------------
// ユーティリティ
// --------------------------------------------------------------------------
function comEscape(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function comFmtYen(num) {
  const n = Math.round(Number(num) || 0);
  return '¥' + n.toLocaleString('ja-JP');
}

function comFmtNum(num) {
  const n = Math.round(Number(num) || 0);
  return n.toLocaleString('ja-JP');
}

function comTodayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function comCurrentMonthStr() {
  return comTodayStr().slice(0, 7);
}

function comNotify(msg, type = 'info') {
  if (typeof window.showToast === 'function') {
    window.showToast(msg, type);
  } else {
    console.log(`[Commission Notify:${type}]`, msg);
  }
}

function generateNextCommissionDocNumber(targetMonth) {
  const ym = (targetMonth || comCurrentMonthStr()).replace('-', '');
  const prefix = `COM-${ym}-`;
  const list = typeof window.getCommissionRecords === 'function' ? window.getCommissionRecords() : [];
  let maxSeq = 0;
  list.forEach(r => {
    const num = String((r && r.docNumber) || '');
    if (num.startsWith(prefix)) {
      const tail = parseInt(num.slice(prefix.length), 10);
      if (!isNaN(tail) && tail > maxSeq) maxSeq = tail;
    }
  });
  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
}

// --------------------------------------------------------------------------
// 純粋計算ロジック（単体テスト・フォーム・プレビュー共用）
// --------------------------------------------------------------------------
export function calculateCommissionLineAmount(line) {
  if (!line) return 0;
  if (line.manualOverride) {
    return Math.round(Number(line.commissionAmount) || 0);
  }
  if (line.calcType === 'fixed') {
    return Math.round(Number(line.fixedAmount) || 0);
  }
  const salesBase = Number(line.salesBase) || 0;
  const ratePct = Number(line.ratePct) || 0;
  return Math.round(salesBase * (ratePct / 100));
}

export function calculateCommissionSummary(record) {
  const lines = Array.isArray(record && record.lines) ? record.lines : [];
  const linesSum = lines.reduce((acc, l) => acc + calculateCommissionLineAmount(l), 0);

  const taxMode = (record && record.taxMode) || 'exclusive_10';
  let subtotalExTax = 0;
  let taxAmount = 0;
  let grossAmount = 0;

  if (taxMode === 'inclusive_10') {
    grossAmount = linesSum;
    taxAmount = Math.floor((grossAmount * 10) / 110);
    subtotalExTax = grossAmount - taxAmount;
  } else if (taxMode === 'exempt') {
    subtotalExTax = linesSum;
    taxAmount = 0;
    grossAmount = linesSum;
  } else {
    // exclusive_10（外税10%）
    subtotalExTax = linesSum;
    taxAmount = Math.floor(subtotalExTax * 0.1);
    grossAmount = subtotalExTax + taxAmount;
  }

  const withholdingBasis = (record && record.withholdingBasis) || 'ex_tax';
  const withholdingBase = withholdingBasis === 'in_tax' ? grossAmount : subtotalExTax;
  const withholdingMode = (record && record.withholdingMode) || 'none';
  let withholdingAmount = 0;

  if (withholdingMode === 'rate_1021') {
    withholdingAmount = Math.floor(Math.max(0, withholdingBase) * 0.1021);
  } else if (withholdingMode === 'diplomat_120k') {
    withholdingAmount = Math.floor(Math.max(0, withholdingBase - 120000) * 0.1021);
  } else if (withholdingMode === 'custom') {
    const manualAmt = record && record.customWithholdingAmount;
    if (manualAmt !== undefined && manualAmt !== null && manualAmt !== '' && !isNaN(Number(manualAmt))) {
      withholdingAmount = Math.max(0, Math.floor(Number(manualAmt)));
    } else {
      const ratePct = Number(record && record.withholdingRate) || 0;
      withholdingAmount = Math.floor(Math.max(0, withholdingBase) * (ratePct / 100));
    }
  } else {
    withholdingAmount = 0;
  }

  const netPayAmount = grossAmount - withholdingAmount;

  return {
    linesCount: lines.length,
    linesSum,
    subtotalExTax,
    taxAmount,
    grossAmount,
    withholdingBase,
    withholdingAmount,
    netPayAmount
  };
}

export function buildCommissionJournalPayload(record, summaryOverride = null) {
  const summary = summaryOverride || calculateCommissionSummary(record);
  const expCode = COMMISSION_EXPENSE_ACCOUNTS[record.accountCode] ? record.accountCode : '619';
  const expName = COMMISSION_EXPENSE_ACCOUNTS[expCode];
  const payCode = COMMISSION_PAYMENT_ACCOUNTS[record.paymentAccountCode] ? record.paymentAccountCode : '102';
  const payName = COMMISSION_PAYMENT_ACCOUNTS[payCode];

  const agentLabel = record.agentCompany
    ? `${record.agentName || ''} (${record.agentCompany})`
    : (record.agentName || '外部営業担当');

  const invNum = String(record.invoiceNumber || '').trim();
  const invType = record.invoiceType || (invNum ? 'qualified' : 'none');
  const invVerified = invType === 'qualified' ? Boolean(invNum) : (invType === 'transitional');
  const expenseTaxType = record.taxMode === 'exempt' ? 'out_of_scope' : 'taxable_10';

  const debitLines = [];
  if (summary.subtotalExTax !== 0 || summary.grossAmount === 0) {
    debitLines.push({
      accountCode: expCode,
      accountName: expName,
      subAccount: agentLabel,
      amount: summary.subtotalExTax,
      taxType: expenseTaxType,
      invoiceType: invType,
      invoiceNumber: invNum,
      invoiceVerified: invVerified
    });
  }
  if (summary.taxAmount > 0) {
    debitLines.push({
      accountCode: '116',
      accountName: '仮払消費税',
      subAccount: agentLabel,
      amount: summary.taxAmount,
      taxType: 'out_of_scope',
      invoiceType: invType,
      invoiceNumber: invNum,
      invoiceVerified: invVerified
    });
  }

  const creditLines = [];
  if (summary.withholdingAmount > 0) {
    creditLines.push({
      accountCode: '214',
      accountName: '預り金',
      subAccount: '源泉所得税（営業報酬）',
      amount: summary.withholdingAmount,
      taxType: 'out_of_scope'
    });
  }
  if (summary.netPayAmount !== 0 || creditLines.length === 0) {
    creditLines.push({
      accountCode: payCode,
      accountName: payName,
      subAccount: agentLabel,
      amount: summary.netPayAmount,
      taxType: 'out_of_scope'
    });
  }

  return {
    id: record.journalId || undefined,
    date: record.paymentDate || `${record.targetMonth || comCurrentMonthStr()}-25`,
    entryNumber: record.docNumber || `COM-${record.targetMonth || ''}`,
    sourceType: 'commission',
    sourceId: record.id,
    description: `外部営業マージン支払 (${agentLabel} / ${record.targetMonth || ''}分 ${record.docNumber || ''})`.trim(),
    debitLines,
    creditLines
  };
}

// --------------------------------------------------------------------------
// レコード初期化＆フォーム同期
// --------------------------------------------------------------------------
function createEmptyCommissionRecord() {
  const ym = comCurrentMonthStr();
  return {
    id: '',
    docNumber: generateNextCommissionDocNumber(ym),
    targetMonth: ym,
    paymentDate: comTodayStr(),
    agentId: '',
    agentName: '',
    agentCompany: '',
    agentBankInfo: '',
    accountCode: '619',
    paymentAccountCode: '102',
    syncAccounting: true,
    status: 'draft',
    taxMode: 'exempt',
    invoiceType: 'none',
    invoiceNumber: '',
    withholdingMode: 'diplomat_120k',
    withholdingBasis: 'ex_tax',
    withholdingRate: 10.21,
    customWithholdingAmount: '',
    defaultRate: COMMISSION_DEFAULT_RATE,
    defaultFixedAmount: COMMISSION_DEFAULT_FIXED_DP5000,
    notes: '',
    journalId: '',
    lines: []
  };
}

function populateAgentDropdown(selectedId = '') {
  const sel = document.getElementById('comInputAgentId');
  if (!sel) return;
  const agents = typeof window.getCommissionAgents === 'function' ? window.getCommissionAgents() : [];
  let html = '<option value="">-- 外部営業担当を選択（またはマスタ新規登録） --</option>';
  agents.forEach(a => {
    const label = a.companyName ? `${a.name}（${a.companyName}）` : a.name;
    html += `<option value="${comEscape(a.id)}" ${a.id === selectedId ? 'selected' : ''}>${comEscape(label)}</option>`;
  });
  sel.innerHTML = html;
}

function applyAgentDefaultsToRecord(agent) {
  if (!agent || !currentCommissionRecord) return;
  currentCommissionRecord.agentId = agent.id;
  currentCommissionRecord.agentName = agent.name || '';
  currentCommissionRecord.agentCompany = agent.companyName || '';
  currentCommissionRecord.agentBankInfo = agent.bankInfo || '';
  currentCommissionRecord.taxMode = agent.taxMode || 'exempt';
  currentCommissionRecord.withholdingMode = agent.withholdingMode || (agent.type === 'corporate' ? 'none' : 'diplomat_120k');
  currentCommissionRecord.withholdingBasis = agent.withholdingBasis || 'ex_tax';
  currentCommissionRecord.withholdingRate = agent.withholdingRate !== undefined ? Number(agent.withholdingRate) : 10.21;
  currentCommissionRecord.invoiceType = agent.invoiceType || (agent.invoiceNumber ? 'qualified' : 'none');
  currentCommissionRecord.invoiceNumber = agent.invoiceNumber || '';
  currentCommissionRecord.accountCode = agent.defaultAccountCode || '619';
  currentCommissionRecord.defaultRate = agent.defaultRate !== undefined ? Number(agent.defaultRate) : COMMISSION_DEFAULT_RATE;
  currentCommissionRecord.defaultFixedAmount = agent.defaultFixedAmount !== undefined ? Number(agent.defaultFixedAmount) : COMMISSION_DEFAULT_FIXED_DP5000;
}

function writeRecordToForm(rec) {
  currentCommissionRecord = JSON.parse(JSON.stringify(rec || createEmptyCommissionRecord()));
  populateAgentDropdown(currentCommissionRecord.agentId || '');

  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.value = v !== undefined && v !== null ? v : '';
  };
  const setChk = (id, b) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(b);
  };

  setVal('comInputDocNumber', currentCommissionRecord.docNumber);
  setVal('comInputTargetMonth', currentCommissionRecord.targetMonth);
  setVal('comInputPaymentDate', currentCommissionRecord.paymentDate);
  setVal('comInputAgentName', currentCommissionRecord.agentName);
  setVal('comInputAgentCompany', currentCommissionRecord.agentCompany);
  setVal('comInputAgentBankInfo', currentCommissionRecord.agentBankInfo);
  setVal('comInputAccountCode', currentCommissionRecord.accountCode || '619');
  setVal('comInputPaymentAccountCode', currentCommissionRecord.paymentAccountCode || '102');
  setChk('comInputSyncAccounting', currentCommissionRecord.syncAccounting !== false);
  setVal('comInputTaxMode', currentCommissionRecord.taxMode || 'exclusive_10');
  setVal('comInputInvoiceType', currentCommissionRecord.invoiceType || 'none');
  setVal('comInputInvoiceNumber', currentCommissionRecord.invoiceNumber || '');
  setVal('comInputWithholdingMode', currentCommissionRecord.withholdingMode || 'none');
  setVal('comInputWithholdingBasis', currentCommissionRecord.withholdingBasis || 'ex_tax');
  setVal('comInputWithholdingRate', currentCommissionRecord.withholdingRate !== undefined ? currentCommissionRecord.withholdingRate : 10.21);
  setVal('comInputCustomWithholdingAmt', currentCommissionRecord.customWithholdingAmount !== undefined ? currentCommissionRecord.customWithholdingAmount : '');
  setVal('comInputNotes', currentCommissionRecord.notes || '');

  toggleCustomWithholdingFields();
  renderCommissionLinesTable();
  renderCommissionSummaryAndPreview();
  updateCommissionStatusBar();
}

function syncRecordFromForm() {
  if (!currentCommissionRecord) currentCommissionRecord = createEmptyCommissionRecord();
  const getVal = (id, fb = '') => {
    const el = document.getElementById(id);
    return el ? el.value : fb;
  };
  const getChk = (id) => {
    const el = document.getElementById(id);
    return el ? Boolean(el.checked) : false;
  };

  currentCommissionRecord.docNumber = getVal('comInputDocNumber').trim() || generateNextCommissionDocNumber(getVal('comInputTargetMonth'));
  currentCommissionRecord.targetMonth = getVal('comInputTargetMonth') || comCurrentMonthStr();
  currentCommissionRecord.paymentDate = getVal('comInputPaymentDate') || comTodayStr();
  currentCommissionRecord.agentId = getVal('comInputAgentId');
  currentCommissionRecord.agentName = getVal('comInputAgentName').trim();
  currentCommissionRecord.agentCompany = getVal('comInputAgentCompany').trim();
  currentCommissionRecord.agentBankInfo = getVal('comInputAgentBankInfo').trim();
  currentCommissionRecord.accountCode = getVal('comInputAccountCode', '619');
  currentCommissionRecord.paymentAccountCode = getVal('comInputPaymentAccountCode', '102');
  currentCommissionRecord.syncAccounting = getChk('comInputSyncAccounting');
  currentCommissionRecord.taxMode = getVal('comInputTaxMode', 'exclusive_10');
  currentCommissionRecord.invoiceType = getVal('comInputInvoiceType', 'none');
  currentCommissionRecord.invoiceNumber = getVal('comInputInvoiceNumber').trim();
  currentCommissionRecord.withholdingMode = getVal('comInputWithholdingMode', 'none');
  currentCommissionRecord.withholdingBasis = getVal('comInputWithholdingBasis', 'ex_tax');
  currentCommissionRecord.withholdingRate = Number(getVal('comInputWithholdingRate', '10.21')) || 0;
  const custAmt = getVal('comInputCustomWithholdingAmt').trim();
  currentCommissionRecord.customWithholdingAmount = custAmt === '' ? '' : Math.max(0, Math.floor(Number(custAmt) || 0));
  currentCommissionRecord.notes = getVal('comInputNotes');

  return currentCommissionRecord;
}

function toggleCustomWithholdingFields() {
  const modeEl = document.getElementById('comInputWithholdingMode');
  const box = document.getElementById('comCustomWithholdingBox');
  if (!modeEl || !box) return;
  box.style.display = modeEl.value === 'custom' ? 'grid' : 'none';
}

function updateCommissionStatusBar() {
  const badge = document.getElementById('comStatusBadge');
  const btnUnconfirm = document.getElementById('btnComUnconfirm');
  const btnConfirm = document.getElementById('btnComConfirm');
  if (!currentCommissionRecord) return;
  const st = currentCommissionRecord.status || 'draft';

  if (badge) {
    if (st === 'paid') {
      badge.textContent = currentCommissionRecord.journalId
        ? '✅ 支払確定（財務会計 仕訳連動中）'
        : '✅ 支払確定（会計連動なし）';
      badge.style.background = '#ecfdf5';
      badge.style.color = '#047857';
      badge.style.borderColor = '#6ee7b7';
    } else {
      badge.textContent = '📝 下書き（未確定）';
      badge.style.background = '#fffbeb';
      badge.style.color = '#b45309';
      badge.style.borderColor = '#fde68a';
    }
  }
  if (btnUnconfirm) {
    btnUnconfirm.style.display = st === 'paid' ? 'inline-flex' : 'none';
  }
  if (btnConfirm) {
    btnConfirm.innerHTML = st === 'paid'
      ? '🔄 支払確定データを再更新'
      : '✅ 支払確定（仕訳連動）';
  }
}

// --------------------------------------------------------------------------
// 明細行テーブル描画・編集
// --------------------------------------------------------------------------
function renderCommissionLinesTable() {
  const tbody = document.getElementById('comLinesTableBody');
  if (!tbody || !currentCommissionRecord) return;
  const lines = Array.isArray(currentCommissionRecord.lines) ? currentCommissionRecord.lines : [];

  if (lines.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="7" style="text-align: center; padding: 28px 12px; color: #64748b; background: #f8fafc;">
          明細行がまだありません。「📄 確定伝票から引用」または「➕ 自由入力行を追加」で報酬明細を追加してください。
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = lines.map((line, idx) => {
    const calcAmt = calculateCommissionLineAmount(line);
    const isRate = line.calcType !== 'fixed';
    const lineTag = (line.docLineIndex !== undefined && line.docLineIndex !== null && line.docLineIndex !== '')
      ? ` #${Number(line.docLineIndex) + 1}`
      : '';
    const srcBadge = line.sourceType === 'invoice'
      ? `<span style="display:inline-block; font-size:10px; font-weight:700; padding:2px 6px; border-radius:4px; background:#eff6ff; color:#1d4ed8; border:1px solid #bfdbfe;">売上引用${lineTag}</span>`
      : `<span style="display:inline-block; font-size:10px; font-weight:700; padding:2px 6px; border-radius:4px; background:#f3e8ff; color:#7e22ce; border:1px solid #d8b4fe;">自由入力</span>`;

    return `
      <tr data-line-index="${idx}" style="border-bottom: 1px solid #e2e8f0; vertical-align: middle;">
        <td style="padding: 8px 6px;">
          <div style="display:flex; flex-direction:column; gap:3px;">
            <div>${srcBadge}</div>
            <input type="text" class="form-input com-line-input" data-field="docNumber" data-idx="${idx}"
              value="${comEscape(line.docNumber || '')}" placeholder="伝票番号等"
              style="font-size: 0.78rem; padding: 4px 6px;">
            <input type="date" class="form-input com-line-input" data-field="issueDate" data-idx="${idx}"
              value="${comEscape(line.issueDate || '')}"
              style="font-size: 0.75rem; padding: 3px 5px; color:#475569;">
          </div>
        </td>
        <td style="padding: 8px 6px;">
          <input type="text" class="form-input com-line-input" data-field="clientName" data-idx="${idx}"
            value="${comEscape(line.clientName || '')}" placeholder="販売先・取引先名"
            style="font-size: 0.82rem; padding: 4px 6px; margin-bottom: 4px; font-weight: 600;">
          <input type="text" class="form-input com-line-input" data-field="itemSummary" data-idx="${idx}"
            value="${comEscape(line.itemSummary || '')}" placeholder="案件名・商品名・摘要"
            style="font-size: 0.78rem; padding: 4px 6px;">
        </td>
        <td style="padding: 8px 6px;">
          <input type="number" class="form-input com-line-input" data-field="salesBase" data-idx="${idx}"
            value="${Math.round(Number(line.salesBase) || 0)}" min="0" step="1"
            style="font-size: 0.82rem; padding: 4px 6px; text-align: right; ${isRate ? '' : 'background:#f8fafc; color:#94a3b8;'}">
        </td>
        <td style="padding: 8px 6px;">
          <select class="form-input com-line-input" data-field="calcType" data-idx="${idx}"
            style="font-size: 0.8rem; padding: 4px 6px;">
            <option value="rate" ${isRate ? 'selected' : ''}>定率 (%)</option>
            <option value="fixed" ${!isRate ? 'selected' : ''}>定額 (円)</option>
          </select>
        </td>
        <td style="padding: 8px 6px;">
          ${isRate ? `
            <div style="display:flex; align-items:center; gap:3px;">
              <input type="number" class="form-input com-line-input" data-field="ratePct" data-idx="${idx}"
                value="${line.ratePct !== undefined ? line.ratePct : 10}" step="0.1" min="0" max="100"
                style="font-size: 0.82rem; padding: 4px 6px; text-align: right; width: 70px;">
              <span style="font-size: 0.78rem; font-weight:700; color:#475569;">%</span>
            </div>
          ` : `
            <div style="display:flex; align-items:center; gap:3px;">
              <input type="number" class="form-input com-line-input" data-field="fixedAmount" data-idx="${idx}"
                value="${Math.round(Number(line.fixedAmount) || 0)}" step="100" min="0"
                style="font-size: 0.82rem; padding: 4px 6px; text-align: right; width: 92px;">
              <span style="font-size: 0.78rem; font-weight:700; color:#475569;">円</span>
            </div>
          `}
        </td>
        <td style="padding: 8px 6px;">
          <input type="number" class="form-input com-line-input" data-field="commissionAmount" data-idx="${idx}"
            value="${calcAmt}" step="1"
            style="font-size: 0.88rem; padding: 4px 6px; text-align: right; font-weight: 800; color: #0f172a; background: ${line.manualOverride ? '#fef3c7' : '#ffffff'};">
          ${line.manualOverride ? `<div style="font-size:10px; color:#b45309; text-align:right; margin-top:2px;">手動上書 <button type="button" class="com-reset-override" data-idx="${idx}" style="border:none; background:none; color:#2563eb; cursor:pointer; text-decoration:underline; font-size:10px; padding:0;">自動に戻す</button></div>` : ''}
        </td>
        <td style="padding: 8px 4px; text-align: center;">
          <button type="button" class="btn btn-secondary btn-xs com-remove-line" data-idx="${idx}"
            style="color: #dc2626; border-color: #fecaca; background: #fef2f2; padding: 4px 8px;" title="行を削除">✕</button>
        </td>
      </tr>
    `;
  }).join('');
}

// --------------------------------------------------------------------------
// 金額集計・自動仕訳プレビュー・A4支払い明細書ライブプレビュー描画
// --------------------------------------------------------------------------
function renderCommissionSummaryAndPreview() {
  const rec = syncRecordFromForm();
  const s = calculateCommissionSummary(rec);
  const isNoTax = (rec.taxMode === 'exempt');

  const setText = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };
  setText('comSumExTaxLabel', isNoTax ? '報酬合計（消費税無し）' : '報酬小計（税抜）');
  setText('comSumExTax', comFmtYen(s.subtotalExTax));
  setText('comSumTax', comFmtYen(s.taxAmount));
  setText('comSumGross', comFmtYen(s.grossAmount));
  setText('comSumWithholding', s.withholdingAmount > 0 ? `- ${comFmtYen(s.withholdingAmount)}` : '¥0');
  setText('comSumNetPay', comFmtYen(s.netPayAmount));

  const taxRow = document.getElementById('comSumTaxRow');
  const grossRow = document.getElementById('comSumGrossRow');
  if (taxRow) taxRow.style.display = isNoTax ? 'none' : 'flex';
  if (grossRow) grossRow.style.display = isNoTax ? 'none' : 'flex';

  // 自動仕訳プレビュー
  const jnlBox = document.getElementById('comJournalPreviewBox');
  if (jnlBox) {
    if (!rec.syncAccounting) {
      jnlBox.innerHTML = `<div style="color:#64748b; font-size:0.8rem;">※ 「財務会計連動」が OFF のため、支払確定しても仕訳は起票されません。</div>`;
    } else {
      const jp = buildCommissionJournalPayload(rec, s);
      const debitHtml = jp.debitLines.map(l => `
        <div style="display:flex; justify-content:space-between; gap:8px;">
          <span>${comEscape(l.accountCode)} ${comEscape(l.accountName)}</span>
          <span style="font-weight:700;">${comFmtYen(l.amount)}</span>
        </div>
      `).join('');
      const creditHtml = jp.creditLines.map(l => `
        <div style="display:flex; justify-content:space-between; gap:8px;">
          <span>${comEscape(l.accountCode)} ${comEscape(l.accountName)}${l.subAccount ? ` (${comEscape(l.subAccount)})` : ''}</span>
          <span style="font-weight:700;">${comFmtYen(l.amount)}</span>
        </div>
      `).join('');
      jnlBox.innerHTML = `
        <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px; font-size:0.78rem;">
          <div style="background:#eff6ff; border:1px solid #bfdbfe; border-radius:6px; padding:8px;">
            <div style="font-weight:800; color:#1d4ed8; margin-bottom:4px;">${isNoTax ? '借方（費用・消費税なし）' : '借方（費用・仮払消費税）'}</div>
            ${debitHtml}
          </div>
          <div style="background:#ecfdf5; border:1px solid #a7f3d0; border-radius:6px; padding:8px;">
            <div style="font-weight:800; color:#047857; margin-bottom:4px;">貸方（預り金・支払口座）</div>
            ${creditHtml}
          </div>
        </div>
      `;
    }
  }

  // 右ペインのライブプレビュー
  const previewEl = document.getElementById('comLivePreviewSheet');
  if (previewEl) {
    previewEl.innerHTML = buildCommissionStatementBodyHtml(rec, s, false);
  }
}

function buildCommissionStatementBodyHtml(rec, summary, isForPrint = false) {
  const issuer = typeof window.loadIssuerProfile === 'function' ? (window.loadIssuerProfile() || {}) : {};
  const s = summary || calculateCommissionSummary(rec);
  const lines = Array.isArray(rec.lines) ? rec.lines : [];
  const count = lines.length;

  // 明細数に応じて密度を自動調整（A4 1枚に無理なく収まりやすくする）
  const isDense = isForPrint && count >= 15;
  const isCompact = isForPrint && count >= 9 && !isDense;

  const cellPad = isDense ? 'padding:4px 5px;' : (isCompact ? 'padding:5px 7px;' : 'padding:7px 8px;');
  const titleFont = isDense ? 'font-size:10.5px;' : (isCompact ? 'font-size:11px;' : 'font-size:11.5px;');
  const subFont = isDense ? 'font-size:9.5px;' : (isCompact ? 'font-size:10px;' : 'font-size:10.5px;');

  const recipientCompany = rec.agentCompany ? `<div style="font-size:12px; color:#334155; font-weight:700; margin-bottom:1px;">${comEscape(rec.agentCompany)}</div>` : '';
  const recipientName = rec.agentName ? `${comEscape(rec.agentName)} 様` : '（支払先未指定）';
  const targetYmText = rec.targetMonth ? `${rec.targetMonth.replace('-', '年')}月度` : '';

  const stampImg = issuer.stampDataUrl
    ? `<img src="${issuer.stampDataUrl}" alt="社印" style="position:absolute; right:-10px; top:3px; width:58px; height:58px; opacity:0.85; mix-blend-mode:multiply; transform:rotate(-1.5deg); pointer-events:none; z-index:10;">`
    : '';

  const rowsHtml = count > 0
    ? lines.map((l, idx) => {
        const amt = calculateCommissionLineAmount(l);
        const isFixed = l.calcType === 'fixed';
        const rateDisp = isFixed ? '定額' : `${Number(l.ratePct || 0)}%`;
        const rowBg = idx % 2 === 1 ? '#f8fafc' : '#ffffff';
        const dateDisp = l.issueDate ? String(l.issueDate).replace(/-/g, '/') : '-';
        const clientText = comEscape(l.clientName || '-');
        const endUserBadge = l.endUserName
          ? `<span style="display:inline-block; margin-left:5px; font-size:9.5px; font-weight:600; color:#047857; background:#ecfdf5; border:1px solid #a7f3d0; padding:0 4px; border-radius:3px;">${comEscape(l.endUserName)} 様分</span>`
          : '';
        const docBadge = l.docNumber
          ? `<span style="display:inline-block; margin-left:5px; font-size:9.5px; font-weight:600; color:#475569; font-family:monospace;">${comEscape(l.docNumber)}</span>`
          : '';
        const itemText = comEscape(l.itemSummary || '-');

        // 15行以上の多明細時は1行寄りの高密度表示にしてA4 1ページ収容性を高める
        const detailHtml = isDense
          ? `<div style="line-height:1.3;">
               <span style="font-weight:700; color:#0f172a; ${titleFont}">${clientText}</span>${endUserBadge}${docBadge}
               <span style="color:#475569; ${subFont} margin-left:6px;">／ ${itemText}</span>
             </div>`
          : `<div style="line-height:1.38;">
               <div style="font-weight:700; color:#0f172a; ${titleFont} margin-bottom:1px;">
                 ${clientText}${endUserBadge}${docBadge}
               </div>
               <div style="${subFont} color:#334155;">${itemText}</div>
             </div>`;

        return `
          <tr style="background:${rowBg}; break-inside:avoid; page-break-inside:avoid;">
            <td style="${cellPad} border-bottom:1px solid #cbd5e1; border-right:1px solid #e2e8f0; text-align:center; color:#64748b; ${subFont} vertical-align:middle;">${idx + 1}</td>
            <td style="${cellPad} border-bottom:1px solid #cbd5e1; border-right:1px solid #e2e8f0; text-align:center; color:#334155; ${subFont} white-space:nowrap; font-variant-numeric:tabular-nums; vertical-align:middle;">${comEscape(dateDisp)}</td>
            <td style="${cellPad} border-bottom:1px solid #cbd5e1; border-right:1px solid #e2e8f0; vertical-align:middle;">
              ${detailHtml}
            </td>
            <td style="${cellPad} border-bottom:1px solid #cbd5e1; border-right:1px solid #e2e8f0; text-align:right; color:#334155; ${titleFont} white-space:nowrap; font-variant-numeric:tabular-nums; vertical-align:middle;">${isFixed ? '-' : comFmtYen(l.salesBase)}</td>
            <td style="${cellPad} border-bottom:1px solid #cbd5e1; border-right:1px solid #e2e8f0; text-align:center; white-space:nowrap; vertical-align:middle;">
              <span style="display:inline-block; font-size:10px; font-weight:700; padding:1px 5px; border-radius:4px; ${isFixed ? 'background:#f5f3ff; color:#6d28d9; border:1px solid #ddd6fe;' : 'background:#eff6ff; color:#1d4ed8; border:1px solid #bfdbfe;'}">${comEscape(rateDisp)}</span>
            </td>
            <td style="${cellPad} border-bottom:1px solid #cbd5e1; text-align:right; font-weight:800; color:#0f172a; ${titleFont} white-space:nowrap; font-variant-numeric:tabular-nums; vertical-align:middle;">${comFmtYen(amt)}</td>
          </tr>
        `;
      }).join('')
    : `<tr><td colspan="6" style="padding:20px; text-align:center; color:#94a3b8; border-bottom:1px solid #cbd5e1;">明細行がありません</td></tr>`;

  // 印刷時は @page margin に任せて二重余白をなくし、A4縦いっぱいを活用
  const wrapPad = isForPrint ? '4mm 6mm' : '16px';
  const headerMb = isForPrint ? 'margin-bottom:10px; padding-bottom:7px;' : 'margin-bottom:14px; padding-bottom:10px;';
  const topBlockMb = isForPrint ? 'margin-bottom:10px;' : 'margin-bottom:14px;';
  const tableMb = isForPrint ? 'margin-bottom:10px;' : 'margin-bottom:14px;';

  return `
    <div id="commissionPrintRoot" style="font-family: 'Hiragino Kaku Gothic ProN', 'Yu Gothic', sans-serif; color: #0f172a; padding: ${wrapPad}; background: #ffffff; line-height: 1.4; font-size: 11.5px;">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; border-bottom: 2.5px solid #1e3a8a; ${headerMb}">
        <div>
          <div style="font-size: 18px; font-weight: 800; letter-spacing: 0.14em; color: #1e3a8a;">支 払 い 明 細 書</div>
          <div style="font-size: 10.5px; color: #475569; margin-top: 1px;">（外部営業マージン・業務委託報酬明細）</div>
        </div>
        <div style="text-align:right; font-size:10.5px; color:#334155; line-height:1.45;">
          <div>明細番号：<strong>${comEscape(rec.docNumber || '-')}</strong></div>
          <div>対象月度：<strong>${comEscape(targetYmText)}</strong></div>
          <div>お支払日：<strong>${comEscape(rec.paymentDate || '-')}</strong></div>
        </div>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap: 14px; ${topBlockMb}">
        <div style="flex:1;">
          ${recipientCompany}
          <div style="font-size: 16px; font-weight: 800; border-bottom: 1.5px solid #334155; padding-bottom: 3px; margin-bottom: 8px; display:inline-block; min-width: 220px;">
            ${recipientName}
          </div>
          <div style="background: #eff6ff; border: 1.5px solid #93c5fd; border-radius: 6px; padding: 7px 12px; display:flex; justify-content:space-between; align-items:center;">
            <span style="font-size: 11.5px; font-weight: 700; color: #1e40af;">差引お支払額（お振込額）</span>
            <span style="font-size: 18px; font-weight: 900; color: #1e3a8a; font-variant-numeric:tabular-nums;">${comFmtYen(s.netPayAmount)}</span>
          </div>
        </div>

        <div style="width: 250px; font-size: 10.5px; color: #334155; text-align: right; padding-right: 12px; padding-top: 2px; line-height:1.45;">
          <div style="position: relative; display: inline-block; margin-bottom: 3px;">
            <span style="font-size: 13.5px; font-weight: 800; color: #0f172a;">${comEscape(issuer.name || '株式会社アルバワークス')}</span>
            ${stampImg}
          </div>
          ${issuer.zip ? `<div>〒${comEscape(issuer.zip)}</div>` : ''}
          ${issuer.address ? `<div>${comEscape(issuer.address)}</div>` : ''}
          ${issuer.tel ? `<div>TEL: ${comEscape(issuer.tel)}</div>` : ''}
          ${issuer.invoiceNumber ? `<div>登録番号: ${comEscape(issuer.invoiceNumber)}</div>` : ''}
        </div>
      </div>

      <table style="width:100%; border-collapse: collapse; ${tableMb} font-size: 11px; border: 1px solid #cbd5e1;">
        <thead style="display:table-header-group;">
          <tr style="background:#1e3a8a; color:#ffffff;">
            <th style="padding:6px 4px; width:28px; text-align:center; font-weight:700;">No</th>
            <th style="padding:6px 5px; width:74px; text-align:center; font-weight:700; white-space:nowrap;">計上日</th>
            <th style="padding:6px 8px; text-align:left; font-weight:700;">得意先・対象品目 / 伝票番号</th>
            <th style="padding:6px 6px; width:82px; text-align:right; font-weight:700; white-space:nowrap;">売上(税抜)</th>
            <th style="padding:6px 5px; width:54px; text-align:center; font-weight:700; white-space:nowrap;">率/定額</th>
            <th style="padding:6px 6px; width:86px; text-align:right; font-weight:700; white-space:nowrap;">報酬金額</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>

      <div style="display:flex; justify-content:space-between; gap:14px; align-items:flex-start; break-inside:avoid; page-break-inside:avoid;">
        <div style="flex:1; font-size: 10.5px; color: #334155;">
          ${rec.agentBankInfo ? `
            <div style="border:1px solid #cbd5e1; border-radius:6px; padding:6px 9px; margin-bottom:6px; background:#f8fafc;">
              <div style="font-weight:700; color:#1e293b; margin-bottom:2px;">【お振込先口座】</div>
              <div style="white-space:pre-wrap;">${comEscape(rec.agentBankInfo)}</div>
            </div>
          ` : ''}
          ${rec.notes ? `
            <div style="border:1px solid #cbd5e1; border-radius:6px; padding:6px 9px;">
              <div style="font-weight:700; color:#1e293b; margin-bottom:2px;">【備考・連絡事項】</div>
              <div style="white-space:pre-wrap;">${comEscape(rec.notes)}</div>
            </div>
          ` : ''}
        </div>

        <table style="width: 245px; border-collapse: collapse; font-size: 11px; border: 1px solid #cbd5e1;">
          ${rec.taxMode === 'exempt' ? `
          <tr>
            <td style="padding:5px 9px; background:#f8fafc; border-bottom:1px solid #cbd5e1;">報酬金額</td>
            <td style="padding:5px 9px; text-align:right; font-weight:700; border-bottom:1px solid #cbd5e1; font-variant-numeric:tabular-nums;">${comFmtYen(s.subtotalExTax)}</td>
          </tr>
          ` : `
          <tr>
            <td style="padding:5px 9px; background:#f8fafc; border-bottom:1px solid #cbd5e1;">報酬金額（税抜）</td>
            <td style="padding:5px 9px; text-align:right; font-weight:700; border-bottom:1px solid #cbd5e1; font-variant-numeric:tabular-nums;">${comFmtYen(s.subtotalExTax)}</td>
          </tr>
          <tr>
            <td style="padding:5px 9px; background:#f8fafc; border-bottom:1px solid #cbd5e1;">消費税額等（10%）</td>
            <td style="padding:5px 9px; text-align:right; font-weight:700; border-bottom:1px solid #cbd5e1; font-variant-numeric:tabular-nums;">${comFmtYen(s.taxAmount)}</td>
          </tr>
          <tr>
            <td style="padding:5px 9px; background:#f1f5f9; font-weight:700; border-bottom:1px solid #cbd5e1;">税込報酬合計</td>
            <td style="padding:5px 9px; background:#f1f5f9; text-align:right; font-weight:800; border-bottom:1px solid #cbd5e1; font-variant-numeric:tabular-nums;">${comFmtYen(s.grossAmount)}</td>
          </tr>
          `}
          <tr>
            <td style="padding:5px 9px; background:#f8fafc; border-bottom:1px solid #cbd5e1; color:#b91c1c;">源泉徴収税額</td>
            <td style="padding:5px 9px; text-align:right; font-weight:700; border-bottom:1px solid #cbd5e1; color:#b91c1c; font-variant-numeric:tabular-nums;">${s.withholdingAmount > 0 ? `- ${comFmtYen(s.withholdingAmount)}` : '¥0'}</td>
          </tr>
          <tr>
            <td style="padding:7px 9px; background:#1e3a8a; color:#ffffff; font-weight:800;">差引お支払金額</td>
            <td style="padding:7px 9px; background:#1e3a8a; color:#ffffff; text-align:right; font-weight:900; font-size:12.5px; font-variant-numeric:tabular-nums;">${comFmtYen(s.netPayAmount)}</td>
          </tr>
        </table>
      </div>
    </div>
  `;
}

export function printCommissionStatement(record = null) {
  const target = record || syncRecordFromForm();
  const s = calculateCommissionSummary(target);
  console.log('【営業マージン印刷】A4支払い明細書生成開始', { docNumber: target.docNumber, agentName: target.agentName, netPayAmount: s.netPayAmount, lineCount: (target.lines || []).length });

  const docTitle = `支払い明細書_${target.docNumber || ''}_${target.agentName || '外部営業担当'}`;
  const bodyHtml = buildCommissionStatementBodyHtml(target, s, true);
  const win = window.open('', '_blank', 'width=940,height=1080');
  if (!win) {
    alert('ポップアップがブロックされました。ブラウザのポップアップ許可を有効にして再度お試しください。');
    return;
  }
  win.document.write(`<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <title>${comEscape(docTitle)}</title>
  <style>
    @page { size: A4 portrait; margin: 6mm 7mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    body { margin: 0; padding: 0; background: #e2e8f0; display: flex; flex-direction: column; align-items: center; }
    .print-toolbar { width: 100%; background: #1e293b; color: #fff; padding: 10px 20px; display: flex; justify-content: space-between; align-items: center; font-family: sans-serif; font-size: 13px; gap: 12px; flex-wrap: wrap; }
    .print-toolbar button { background: #2563eb; color: #fff; border: none; padding: 6px 16px; border-radius: 6px; font-weight: 700; cursor: pointer; font-size: 13px; }
    .sheet-wrapper { width: 196mm; background: #ffffff; margin: 16px auto; box-shadow: 0 4px 16px rgba(0,0,0,0.18); overflow: hidden; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; page-break-inside: avoid; }
    @media print {
      body { background: #ffffff; }
      .print-toolbar { display: none !important; }
      .sheet-wrapper { width: 100%; height: auto; margin: 0; box-shadow: none; overflow: visible; }
    }
  </style>
</head>
<body>
  <div class="print-toolbar">
    <div style="display:flex; align-items:center; gap:12px;">
      <span>📄 ${comEscape(docTitle)}</span>
      <span id="fitScaleBadge" style="font-size:11px; background:#0f172a; color:#38bdf8; padding:3px 8px; border-radius:9999px; font-weight:700;">計算中...</span>
    </div>
    <div style="display:flex; gap:10px; align-items:center;">
      <label style="display:inline-flex; align-items:center; gap:5px; cursor:pointer; font-size:12px;">
        <input type="checkbox" id="chkFitA4OnePage" checked style="width:15px; height:15px;">
        A4 1ページに自動フィット
      </label>
      <button onclick="window.print()">🖨️ 印刷 / PDFとして保存</button>
      <button onclick="window.close()" style="background:#475569;">閉じる</button>
    </div>
  </div>
  <div class="sheet-wrapper" id="sheetWrapper">${bodyHtml}</div>
  <script>
    function applyA4Fit() {
      var chk = document.getElementById('chkFitA4OnePage');
      var root = document.getElementById('commissionPrintRoot');
      var badge = document.getElementById('fitScaleBadge');
      if (!root) return;
      root.style.zoom = '1';
      root.style.transform = '';
      root.style.width = '';
      if (!chk || !chk.checked) {
        if (badge) badge.textContent = '原寸 (100%)';
        return;
      }
      // A4縦 (297mm) - 上下margin(12mm) = 285mm ≒ 1077px (安全係数で1045pxを上限とする)
      var maxPx = 1045;
      var actualH = root.scrollHeight;
      if (actualH > maxPx) {
        var scale = Math.max(0.52, Math.floor((maxPx / actualH) * 1000) / 1000);
        root.style.zoom = String(scale);
        root.style.width = (100 / scale).toFixed(3) + '%';
        if (badge) badge.textContent = 'A4 1枚収容フィット (' + Math.round(scale * 100) + '%)';
      } else {
        if (badge) badge.textContent = 'A4 1枚収容 OK (100%)';
      }
    }
    window.addEventListener('load', function() {
      applyA4Fit();
      var chk = document.getElementById('chkFitA4OnePage');
      if (chk) chk.addEventListener('change', applyA4Fit);
      setTimeout(function() { window.print(); }, 300);
    });
  </script>
</body>
</html>`);
  win.document.close();
}

// --------------------------------------------------------------------------
// 保存・支払確定（財務会計連動）・下書き戻し
// --------------------------------------------------------------------------
function handleSaveCommissionRecord(mode = 'draft') {
  const rec = syncRecordFromForm();
  if (!rec.agentName) {
    comNotify('外部営業担当名を入力するか、一覧から担当者を選択してください', 'warning');
    document.getElementById('comInputAgentName')?.focus();
    return null;
  }
  if (!Array.isArray(rec.lines) || rec.lines.length === 0) {
    comNotify('明細行を1行以上追加してください', 'warning');
    return null;
  }

  const s = calculateCommissionSummary(rec);
  const toSave = {
    ...rec,
    id: rec.id || `com_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
    subtotalExTax: s.subtotalExTax,
    taxAmount: s.taxAmount,
    grossAmount: s.grossAmount,
    withholdingAmount: s.withholdingAmount,
    netPayAmount: s.netPayAmount,
    status: mode === 'paid' ? 'paid' : (rec.status === 'paid' && mode !== 'unconfirm' ? 'paid' : 'draft')
  };

  console.log('【営業マージン保存】実行開始', { mode, id: toSave.id, docNumber: toSave.docNumber, status: toSave.status, summary: s });

  if (toSave.status === 'paid' && toSave.syncAccounting) {
    if (typeof window.saveManualJournal === 'function') {
      const jp = buildCommissionJournalPayload(toSave, s);
      const jId = window.saveManualJournal(jp);
      if (jId) {
        toSave.journalId = jId;
        console.log('【営業マージン会計連動】仕訳起票・更新完了', { journalId: jId, debit: jp.debitLines, credit: jp.creditLines });
      }
    }
  } else if (toSave.journalId && (!toSave.syncAccounting || toSave.status !== 'paid')) {
    if (typeof window.deleteManualJournal === 'function') {
      window.deleteManualJournal(toSave.journalId);
      console.log('【営業マージン会計連動解除】仕訳削除完了', { journalId: toSave.journalId });
    }
    toSave.journalId = '';
  }

  const saved = typeof window.saveCommissionRecord === 'function' ? window.saveCommissionRecord(toSave) : null;
  if (!saved) {
    comNotify('明細の保存に失敗しました', 'error');
    return null;
  }

  writeRecordToForm(saved);
  renderCommissionHistoryTable();
  console.log('【営業マージン保存】完了', { id: saved.id, docNumber: saved.docNumber, status: saved.status });
  comNotify(
    saved.status === 'paid'
      ? `✅ 支払確定を保存しました（差引支払額: ${comFmtYen(s.netPayAmount)}）`
      : `💾 下書き保存しました（${saved.docNumber}）`,
    'success'
  );
  return saved;
}

function handleUnconfirmCommissionRecord() {
  if (!currentCommissionRecord || currentCommissionRecord.status !== 'paid') return;
  if (!confirm('この明細を下書き状態に戻しますか？\n（財務会計へ連動済みの仕訳も自動で取り消されます）')) return;
  console.log('【営業マージン確定取消】実行開始', { id: currentCommissionRecord.id, journalId: currentCommissionRecord.journalId });
  if (currentCommissionRecord.journalId && typeof window.deleteManualJournal === 'function') {
    window.deleteManualJournal(currentCommissionRecord.journalId);
  }
  currentCommissionRecord.status = 'draft';
  currentCommissionRecord.journalId = '';
  const saved = typeof window.saveCommissionRecord === 'function' ? window.saveCommissionRecord(currentCommissionRecord) : currentCommissionRecord;
  writeRecordToForm(saved);
  renderCommissionHistoryTable();
  comNotify('下書き状態に戻し、会計仕訳連動を解除しました', 'info');
}

// --------------------------------------------------------------------------
// 保存済み明細履歴一覧テーブル
// --------------------------------------------------------------------------
function renderCommissionHistoryTable() {
  const tbody = document.getElementById('comHistoryTableBody');
  const kpiBox = document.getElementById('comHistoryKpiSummary');
  if (!tbody) return;

  const filterMonth = (document.getElementById('comHistoryMonthFilter')?.value || '').trim();
  const filterQuery = (document.getElementById('comHistorySearchInput')?.value || '').trim().toLowerCase();

  let records = typeof window.getCommissionRecords === 'function' ? window.getCommissionRecords() : [];
  if (filterMonth) {
    records = records.filter(r => (r.targetMonth || '').startsWith(filterMonth) || (r.paymentDate || '').startsWith(filterMonth));
  }
  if (filterQuery) {
    records = records.filter(r =>
      String(r.docNumber || '').toLowerCase().includes(filterQuery) ||
      String(r.agentName || '').toLowerCase().includes(filterQuery) ||
      String(r.agentCompany || '').toLowerCase().includes(filterQuery)
    );
  }

  let totalGross = 0;
  let totalWh = 0;
  let totalNet = 0;
  let paidCount = 0;
  records.forEach(r => {
    const s = calculateCommissionSummary(r);
    totalGross += s.grossAmount;
    totalWh += s.withholdingAmount;
    totalNet += s.netPayAmount;
    if (r.status === 'paid') paidCount++;
  });

  if (kpiBox) {
    kpiBox.innerHTML = `該当 <strong>${records.length}</strong>件（確定 ${paidCount}件） ／ 報酬合計 <strong>${comFmtYen(totalGross)}</strong> ／ 源泉合計 <strong style="color:#b91c1c;">${comFmtYen(totalWh)}</strong> ／ 差引支払合計 <strong style="color:#1e3a8a;">${comFmtYen(totalNet)}</strong>`;
  }

  if (records.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="8" style="text-align:center; padding:24px; color:#64748b;">該当する営業マージン支払明細はありません。</td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = records.map(r => {
    const s = calculateCommissionSummary(r);
    const isPaid = r.status === 'paid';
    const isEditing = currentCommissionRecord && currentCommissionRecord.id === r.id;
    const statusPill = isPaid
      ? `<span style="display:inline-block; font-size:11px; font-weight:700; padding:2px 8px; border-radius:9999px; background:#ecfdf5; color:#047857; border:1px solid #6ee7b7;">確定${r.journalId ? '・仕訳済' : ''}</span>`
      : `<span style="display:inline-block; font-size:11px; font-weight:700; padding:2px 8px; border-radius:9999px; background:#fffbeb; color:#b45309; border:1px solid #fde68a;">下書き</span>`;

    return `
      <tr style="border-bottom:1px solid #e2e8f0; background:${isEditing ? '#eff6ff' : '#ffffff'};">
        <td style="padding:8px 10px; font-weight:700; color:#1e3a8a;">${comEscape(r.docNumber || '-')}</td>
        <td style="padding:8px 10px;">${comEscape(r.targetMonth || '-')} <span style="font-size:11px; color:#64748b;">(${comEscape(r.paymentDate || '-')})</span></td>
        <td style="padding:8px 10px;">
          <div style="font-weight:700;">${comEscape(r.agentName || '-')}</div>
          ${r.agentCompany ? `<div style="font-size:11px; color:#64748b;">${comEscape(r.agentCompany)}</div>` : ''}
        </td>
        <td style="padding:8px 10px; text-align:center;">${s.linesCount}件</td>
        <td style="padding:8px 10px; text-align:right;">${comFmtYen(s.grossAmount)}</td>
        <td style="padding:8px 10px; text-align:right; color:#b91c1c;">${s.withholdingAmount > 0 ? comFmtYen(s.withholdingAmount) : '-'}</td>
        <td style="padding:8px 10px; text-align:right; font-weight:800;">${comFmtYen(s.netPayAmount)}</td>
        <td style="padding:8px 10px; text-align:center;">${statusPill}</td>
        <td style="padding:8px 10px; text-align:center; white-space:nowrap;">
          <button type="button" class="btn btn-secondary btn-xs com-hist-edit" data-id="${comEscape(r.id)}" style="margin-right:3px;">編集</button>
          <button type="button" class="btn btn-primary btn-xs com-hist-print" data-id="${comEscape(r.id)}" style="margin-right:3px; background:#0284c7; border-color:#0284c7;">印刷</button>
          <button type="button" class="btn btn-secondary btn-xs com-hist-del" data-id="${comEscape(r.id)}" style="color:#dc2626; border-color:#fecaca;">削除</button>
        </td>
      </tr>
    `;
  }).join('');
}

// --------------------------------------------------------------------------
// 外部営業担当マスタ モーダル管理
// --------------------------------------------------------------------------
function openCommissionAgentModal(presetAgentId = null) {
  const modal = document.getElementById('commissionAgentModal');
  if (!modal) return;
  modal.classList.add('active');
  renderCommissionAgentList();
  if (presetAgentId) {
    loadAgentIntoModalForm(presetAgentId);
  } else {
    resetAgentModalForm();
  }
}

function closeCommissionAgentModal() {
  const modal = document.getElementById('commissionAgentModal');
  if (modal) modal.classList.remove('active');
}

function resetAgentModalForm() {
  editingAgentId = null;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setVal('comAgentName', '');
  setVal('comAgentCompany', '');
  setVal('comAgentType', 'individual');
  setVal('comAgentDefaultRate', String(COMMISSION_DEFAULT_RATE));
  setVal('comAgentDefaultFixed', String(COMMISSION_DEFAULT_FIXED_DP5000));
  setVal('comAgentTaxMode', 'exempt');
  setVal('comAgentWhMode', 'diplomat_120k');
  setVal('comAgentWhBasis', 'ex_tax');
  setVal('comAgentWhRate', '10.21');
  setVal('comAgentInvoiceType', 'none');
  setVal('comAgentInvoiceNum', '');
  setVal('comAgentAccountCode', '619');
  setVal('comAgentBankInfo', '');
  setVal('comAgentNote', '');
  const titleEl = document.getElementById('comAgentFormModeTitle');
  if (titleEl) titleEl.textContent = '新規 外部営業担当を登録';
}

function loadAgentIntoModalForm(agentId) {
  const agent = typeof window.getCommissionAgentById === 'function' ? window.getCommissionAgentById(agentId) : null;
  if (!agent) return;
  editingAgentId = agent.id;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v !== undefined && v !== null ? v : ''; };
  setVal('comAgentName', agent.name || '');
  setVal('comAgentCompany', agent.companyName || '');
  setVal('comAgentType', agent.type || 'individual');
  setVal('comAgentDefaultRate', agent.defaultRate !== undefined ? agent.defaultRate : COMMISSION_DEFAULT_RATE);
  setVal('comAgentDefaultFixed', agent.defaultFixedAmount !== undefined ? agent.defaultFixedAmount : COMMISSION_DEFAULT_FIXED_DP5000);
  setVal('comAgentTaxMode', agent.taxMode || 'exempt');
  setVal('comAgentWhMode', agent.withholdingMode || 'none');
  setVal('comAgentWhBasis', agent.withholdingBasis || 'ex_tax');
  setVal('comAgentWhRate', agent.withholdingRate !== undefined ? agent.withholdingRate : 10.21);
  setVal('comAgentInvoiceType', agent.invoiceType || 'none');
  setVal('comAgentInvoiceNum', agent.invoiceNumber || '');
  setVal('comAgentAccountCode', agent.defaultAccountCode || '619');
  setVal('comAgentBankInfo', agent.bankInfo || '');
  setVal('comAgentNote', agent.note || '');
  const titleEl = document.getElementById('comAgentFormModeTitle');
  if (titleEl) titleEl.textContent = `編集中：${agent.name}`;
}

function handleSaveCommissionAgent() {
  const getVal = (id, fb = '') => { const el = document.getElementById(id); return el ? el.value : fb; };
  const name = getVal('comAgentName').trim();
  if (!name) {
    comNotify('担当者氏名を入力してください', 'warning');
    document.getElementById('comAgentName')?.focus();
    return;
  }
  const payload = {
    id: editingAgentId || undefined,
    name,
    companyName: getVal('comAgentCompany').trim(),
    type: getVal('comAgentType', 'individual'),
    defaultRate: Number(getVal('comAgentDefaultRate', String(COMMISSION_DEFAULT_RATE))) || 0,
    defaultFixedAmount: Math.round(Number(getVal('comAgentDefaultFixed', String(COMMISSION_DEFAULT_FIXED_DP5000))) || 0),
    taxMode: getVal('comAgentTaxMode', 'exempt'),
    withholdingMode: getVal('comAgentWhMode', 'none'),
    withholdingBasis: getVal('comAgentWhBasis', 'ex_tax'),
    withholdingRate: Number(getVal('comAgentWhRate', '10.21')) || 0,
    invoiceType: getVal('comAgentInvoiceType', 'none'),
    invoiceNumber: getVal('comAgentInvoiceNum').trim(),
    defaultAccountCode: getVal('comAgentAccountCode', '619'),
    bankInfo: getVal('comAgentBankInfo').trim(),
    note: getVal('comAgentNote').trim()
  };
  console.log('【外部営業担当マスタ保存】実行開始', payload);
  const saved = typeof window.saveCommissionAgent === 'function' ? window.saveCommissionAgent(payload) : null;
  if (!saved) {
    comNotify('担当者の保存に失敗しました', 'error');
    return;
  }
  renderCommissionAgentList();
  populateAgentDropdown(currentCommissionRecord?.agentId || saved.id);

  // 現在開いている明細の担当者ならリアルタイム反映確認または選択
  if (currentCommissionRecord && (!currentCommissionRecord.agentId || currentCommissionRecord.agentId === saved.id)) {
    applyAgentDefaultsToRecord(saved);
    writeRecordToForm(currentCommissionRecord);
  }
  resetAgentModalForm();
  comNotify(`外部営業担当「${saved.name}」を保存しました`, 'success');
}

function renderCommissionAgentList() {
  const container = document.getElementById('comAgentListBody');
  if (!container) return;
  const agents = typeof window.getCommissionAgents === 'function' ? window.getCommissionAgents() : [];
  if (agents.length === 0) {
    container.innerHTML = `<div style="padding:20px; text-align:center; color:#64748b; font-size:0.85rem;">まだ外部営業担当が登録されていません。右側フォームから登録してください。</div>`;
    return;
  }
  const taxText = { exempt: '税抜支給(非課税)', exclusive_10: '外税10%', inclusive_10: '内税10%' };
  const whText = { none: '源泉なし', rate_1021: '10.21%', diplomat_120k: '12万控除10.21%', custom: 'カスタム' };
  container.innerHTML = agents.map(a => `
    <div style="border:1px solid #e2e8f0; border-radius:8px; padding:10px 12px; margin-bottom:8px; background:${editingAgentId === a.id ? '#eff6ff' : '#ffffff'}; display:flex; justify-content:space-between; align-items:center; gap:8px;">
      <div style="min-width:0;">
        <div style="font-weight:800; color:#0f172a; font-size:0.9rem;">${comEscape(a.name)} ${a.companyName ? `<span style="font-weight:500; color:#64748b; font-size:0.8rem;">(${comEscape(a.companyName)})</span>` : ''}</div>
        <div style="font-size:0.75rem; color:#475569; margin-top:2px;">
          料率: ${Number(a.defaultRate || 0)}% ／ 固定: ${comFmtYen(a.defaultFixedAmount || 0)} ／ ${taxText[a.taxMode] || '税抜支給'} ／ ${whText[a.withholdingMode] || 'なし'}
        </div>
      </div>
      <div style="display:flex; gap:4px; flex-shrink:0;">
        <button type="button" class="btn btn-secondary btn-xs com-agent-edit" data-id="${comEscape(a.id)}">編集</button>
        <button type="button" class="btn btn-secondary btn-xs com-agent-del" data-id="${comEscape(a.id)}" style="color:#dc2626; border-color:#fecaca;">削除</button>
      </div>
    </div>
  `).join('');
}

// --------------------------------------------------------------------------
// 確定売上伝票 引用ピッカーモーダル（請求書明細ごとの定率・定額選択対応）
// --------------------------------------------------------------------------
function collectAlreadyUsedInvoiceMap(excludeRecordId = '') {
  const docUsedMap = new Map();
  const lineUsedMap = new Map();
  const records = typeof window.getCommissionRecords === 'function' ? window.getCommissionRecords() : [];
  records.forEach(r => {
    if (!r || r.id === excludeRecordId) return;
    (Array.isArray(r.lines) ? r.lines : []).forEach(l => {
      if (l && l.sourceType === 'invoice' && l.docId) {
        const tag = `${r.docNumber || r.targetMonth} (${r.agentName || ''})`;
        if (l.docLineIndex !== undefined && l.docLineIndex !== null && l.docLineIndex !== '') {
          const lk = `${l.docId}__${l.docLineIndex}`;
          const arr = lineUsedMap.get(lk) || [];
          arr.push(tag);
          lineUsedMap.set(lk, arr);
        } else {
          const arr = docUsedMap.get(l.docId) || [];
          arr.push(tag);
          docUsedMap.set(l.docId, arr);
        }
      }
    });
  });
  return { docUsedMap, lineUsedMap };
}

function calcDocSubtotalExTax(doc) {
  if (!doc) return 0;
  const itemsArr = (doc.fullDoc && Array.isArray(doc.fullDoc.items)) ? doc.fullDoc.items : (doc.items || []);
  if (itemsArr.length > 0) {
    return itemsArr.reduce((acc, it) => {
      if (!it) return acc;
      const qty = Number(it.quantity !== undefined && it.quantity !== null && it.quantity !== '' ? it.quantity : 1);
      const unitPrice = Number(it.unitPrice || 0);
      const amt = (it.amount !== undefined && it.amount !== null && it.unitPrice === undefined)
        ? Math.round(Number(it.amount) || 0)
        : Math.round(qty * unitPrice);
      return acc + amt;
    }, 0);
  }
  const totals = doc.totals || {};
  return Math.round(Number(totals.subtotal ?? doc.subtotal ?? doc.totalAmount ?? 0));
}

function getConfirmedSalesInvoicesForPicker() {
  const history = typeof window.getHistoryList === 'function' ? window.getHistoryList(false) : [];
  const checkConfirmed = typeof window.isActiveConfirmedInvoiceDoc === 'function'
    ? window.isActiveConfirmedInvoiceDoc
    : (d) => d && d.docType !== 'estimate' && d.status !== 'draft';

  return history
    .filter(d => {
      if (!d) return false;
      const resolvedType = (d.fullDoc && d.fullDoc.docType) || d.docType || 'invoice';
      if (resolvedType === 'estimate') return false;
      if (!checkConfirmed(d)) return false;
      const cName = String(d.clientName || (d.fullDoc && d.fullDoc.client && d.fullDoc.client.name) || '').trim();
      if (!d.docNumber && !cName) return false;
      // 納品書(delivery)は社内デモ機・0円無償寄贈を除外し、有償売上納品書（例: 本田塗料店等）を含める
      if (resolvedType === 'delivery') {
        if (cName.includes('社内デモ機')) return false;
        if (calcDocSubtotalExTax(d) <= 0) return false;
      }
      return true;
    })
    .sort((a, b) => String(b.issueDate || '').localeCompare(String(a.issueDate || '')));
}

function calcPickerItemCommission(item) {
  if (!item) return 0;
  if (item.calcType === 'fixed') {
    return Math.round(Number(item.fixedAmount) || 0);
  }
  return Math.round((Number(item.salesBase) || 0) * ((Number(item.ratePct) || 0) / 100));
}

function updatePickerSelectionSummary() {
  let count = 0;
  let total = 0;
  invoicePickerLineMap.forEach(item => {
    if (item && item.checked) {
      count++;
      total += calcPickerItemCommission(item);
    }
  });
  const countEl = document.getElementById('comPickerSelectedCount');
  const totalEl = document.getElementById('comPickerSelectedTotal');
  if (countEl) countEl.textContent = `${count} 件選択中`;
  if (totalEl) totalEl.textContent = `支給合計見込: ${comFmtYen(total)}`;
}

export function isDp5000CommissionTarget(itemOrName, salesBase = null) {
  if (!itemOrName) return false;
  if (salesBase !== null && salesBase !== undefined && Number(salesBase) <= 0) {
    return false;
  }
  const isObj = typeof itemOrName === 'object';
  const name = isObj ? String(itemOrName.name || itemOrName.itemName || '') : String(itemOrName);
  const sku = isObj ? String(itemOrName.sku || '') : '';
  const combinedRaw = `${sku} ${name}`;
  if (!combinedRaw.trim()) return false;

  const norm = combinedRaw
    .normalize('NFKC')
    .replace(/[\u2212\u2010-\u2015\u30fc\uff0d]/g, '-')
    .toLowerCase();

  if (typeof window.isOptionOrSubPartItem === 'function' && window.isOptionOrSubPartItem(itemOrName)) {
    return false;
  }
  if (/オプション|option|延長|バッテリー|電池|充電器|チャージャー|スプレッダー|dp-?ms|dp-?ac|dp-?eg|hic-?025|アクセサリー|部品|パーツ|値引|割引|相殺|調整|修理|オーバーホール|点検|メンテナンス|工賃|送料|手数料|金型|クランプ|3点引き|３点引き/i.test(norm)) {
    return false;
  }

  if (typeof window.classifyDpStockGroupKey === 'function') {
    const grp = window.classifyDpStockGroupKey(itemOrName);
    if (grp === 'grp_dp5000_bundle' || grp === 'grp_dp5000_body') {
      return true;
    }
    if (grp && grp.startsWith('grp_dp5000_bat')) {
      return false;
    }
  }

  return /dp-?5000/.test(norm);
}

export function resolveDefaultCommissionRuleForItem(item, salesBase, defRate = COMMISSION_DEFAULT_RATE, defFixed = COMMISSION_DEFAULT_FIXED_DP5000) {
  const rate = Number(defRate);
  const resolvedRate = !isNaN(rate) ? rate : COMMISSION_DEFAULT_RATE;
  const fixed = Math.round(Number(defFixed));
  const resolvedFixed = !isNaN(fixed) && fixed > 0 ? fixed : COMMISSION_DEFAULT_FIXED_DP5000;

  if (isDp5000CommissionTarget(item, salesBase)) {
    const qtyCount = Math.max(1, Math.round(Number(item && item.quantity) || 1));
    return {
      isDp5000: true,
      calcType: 'fixed',
      ratePct: resolvedRate,
      fixedAmount: resolvedFixed * qtyCount,
      unitFixedAmount: resolvedFixed,
      qtyCount
    };
  }
  return {
    isDp5000: false,
    calcType: 'rate',
    ratePct: resolvedRate,
    fixedAmount: resolvedFixed,
    unitFixedAmount: resolvedFixed,
    qtyCount: 1
  };
}

function initPickerLineStates(defaultRate = COMMISSION_DEFAULT_RATE, defaultFixed = COMMISSION_DEFAULT_FIXED_DP5000) {
  invoicePickerLineMap = new Map();
  invoicePickerOrderedKeys = [];
  const docs = getConfirmedSalesInvoicesForPicker();

  docs.forEach(doc => {
    const itemsArr = (doc.fullDoc && Array.isArray(doc.fullDoc.items)) ? doc.fullDoc.items : (doc.items || []);
    const resolvedClientName = doc.clientName || (doc.fullDoc && doc.fullDoc.client && doc.fullDoc.client.name) || '';
    const resolvedEndUser = doc.endUserName || (doc.fullDoc && (doc.fullDoc.endUserName || (doc.fullDoc.client && doc.fullDoc.client.endUserName))) || '';
    if (itemsArr.length === 0) {
      const salesBase = calcDocSubtotalExTax(doc);
      const key = `${doc.id}__0`;
      const rule = resolveDefaultCommissionRuleForItem({ name: doc.title || '' }, salesBase, defaultRate, defaultFixed);
      invoicePickerLineMap.set(key, {
        key,
        docId: doc.id,
        docLineIndex: 0,
        docNumber: doc.docNumber || '',
        issueDate: doc.issueDate || '',
        clientName: resolvedClientName,
        endUserName: resolvedEndUser,
        title: doc.title || '',
        itemName: doc.title || '伝票一式',
        quantity: 1,
        unit: '式',
        unitPrice: salesBase,
        itemNotes: '',
        salesBase,
        isDp5000: rule.isDp5000,
        unitFixedAmount: rule.unitFixedAmount,
        qtyCount: rule.qtyCount,
        calcType: rule.calcType,
        ratePct: rule.ratePct,
        fixedAmount: rule.fixedAmount,
        checked: false
      });
      invoicePickerOrderedKeys.push(key);
      return;
    }

    itemsArr.forEach((it, idx) => {
      const qty = Number(it.quantity !== undefined && it.quantity !== null && it.quantity !== '' ? it.quantity : 1);
      const unitPrice = Number(it.unitPrice || 0);
      const salesBase = (it.amount !== undefined && it.amount !== null && it.unitPrice === undefined)
        ? Math.round(Number(it.amount) || 0)
        : Math.round(qty * unitPrice);
      const key = `${doc.id}__${idx}`;
      const rule = resolveDefaultCommissionRuleForItem({ ...it, quantity: qty }, salesBase, defaultRate, defaultFixed);
      invoicePickerLineMap.set(key, {
        key,
        docId: doc.id,
        docLineIndex: idx,
        docNumber: doc.docNumber || '',
        issueDate: doc.issueDate || '',
        clientName: resolvedClientName,
        endUserName: resolvedEndUser,
        title: doc.title || '',
        itemName: it.name || `明細 ${idx + 1}`,
        quantity: qty,
        unit: it.unit || '',
        unitPrice,
        itemNotes: it.notes || it.note || it.remarks || '',
        salesBase,
        isDp5000: rule.isDp5000,
        unitFixedAmount: rule.unitFixedAmount,
        qtyCount: rule.qtyCount,
        calcType: rule.calcType,
        ratePct: rule.ratePct,
        fixedAmount: rule.fixedAmount,
        checked: false
      });
      invoicePickerOrderedKeys.push(key);
    });
  });
}

function openCommissionInvoicePicker() {
  const modal = document.getElementById('commissionInvoicePickerModal');
  if (!modal) return;

  const rateEl = document.getElementById('comPickerApplyRate');
  const fixedEl = document.getElementById('comPickerApplyFixed');
  const agent = currentCommissionRecord?.agentId && typeof window.getCommissionAgentById === 'function'
    ? window.getCommissionAgentById(currentCommissionRecord.agentId)
    : null;
  const defRate = agent ? Number(agent.defaultRate ?? COMMISSION_DEFAULT_RATE) : Number(currentCommissionRecord?.defaultRate ?? COMMISSION_DEFAULT_RATE);
  const defFixed = agent ? Number(agent.defaultFixedAmount ?? COMMISSION_DEFAULT_FIXED_DP5000) : Number(currentCommissionRecord?.defaultFixedAmount ?? COMMISSION_DEFAULT_FIXED_DP5000);
  if (rateEl) rateEl.value = defRate;
  if (fixedEl) fixedEl.value = defFixed;

  initPickerLineStates(defRate, defFixed);
  modal.classList.add('active');
  renderCommissionInvoicePickerList();
}

function closeCommissionInvoicePicker() {
  const modal = document.getElementById('commissionInvoicePickerModal');
  if (modal) modal.classList.remove('active');
}

function renderCommissionInvoicePickerList() {
  const tbody = document.getElementById('comPickerTableBody');
  if (!tbody) return;

  const monthFilter = (document.getElementById('comPickerMonthFilter')?.value || '').trim();
  const query = (document.getElementById('comPickerSearchInput')?.value || '').trim().toLowerCase();

  let docs = getConfirmedSalesInvoicesForPicker();
  if (monthFilter) {
    docs = docs.filter(d => String(d.issueDate || '').startsWith(monthFilter));
  }
  if (query) {
    docs = docs.filter(d => {
      const itemsText = ((d.fullDoc && Array.isArray(d.fullDoc.items)) ? d.fullDoc.items : (d.items || []))
        .map(it => `${it.name || ''} ${it.notes || ''}`).join(' ').toLowerCase();
      const cName = String(d.clientName || (d.fullDoc && d.fullDoc.client && d.fullDoc.client.name) || '');
      const eName = String(d.endUserName || (d.fullDoc && (d.fullDoc.endUserName || (d.fullDoc.client && d.fullDoc.client.endUserName))) || '');
      return String(d.docNumber || '').toLowerCase().includes(query) ||
        cName.toLowerCase().includes(query) ||
        eName.toLowerCase().includes(query) ||
        String(d.title || '').toLowerCase().includes(query) ||
        itemsText.includes(query);
    });
  }

  const { docUsedMap, lineUsedMap } = collectAlreadyUsedInvoiceMap(currentCommissionRecord?.id || '');
  const currentLineKeys = new Set();
  const currentDocWholeIds = new Set();
  (currentCommissionRecord?.lines || []).forEach(l => {
    if (!l || !l.docId) return;
    if (l.docLineIndex !== undefined && l.docLineIndex !== null && l.docLineIndex !== '') {
      currentLineKeys.add(`${l.docId}__${l.docLineIndex}`);
    } else {
      currentDocWholeIds.add(l.docId);
    }
  });

  updatePickerSelectionSummary();

  if (docs.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="padding:24px; text-align:center; color:#64748b;">条件に一致する確定済みの納品・請求書が見つかりません。</td></tr>`;
    return;
  }

  const rowsHtml = [];
  docs.forEach(doc => {
    const docId = doc.id;
    const subtotalExTax = calcDocSubtotalExTax(doc);
    const resolvedType = (doc.fullDoc && doc.fullDoc.docType) || doc.docType || 'invoice';
    const typeBadge = resolvedType === 'delivery'
      ? `<span style="font-size:10px; font-weight:800; padding:1px 6px; border-radius:4px; background:#ecfdf5; color:#047857; border:1px solid #a7f3d0;">納品書</span>`
      : resolvedType === 'receipt'
        ? `<span style="font-size:10px; font-weight:800; padding:1px 6px; border-radius:4px; background:#fef3c7; color:#b45309; border:1px solid #fde68a;">領収書</span>`
        : `<span style="font-size:10px; font-weight:800; padding:1px 6px; border-radius:4px; background:#dbeafe; color:#1d4ed8; border:1px solid #bfdbfe;">請求書</span>`;
    const dispClient = doc.clientName || (doc.fullDoc && doc.fullDoc.client && doc.fullDoc.client.name) || '-';
    const dispEndUser = doc.endUserName || (doc.fullDoc && (doc.fullDoc.endUserName || (doc.fullDoc.client && doc.fullDoc.client.endUserName))) || '';
    const docKeys = invoicePickerOrderedKeys.filter(k => k.startsWith(`${docId}__`));
    const allChecked = docKeys.length > 0 && docKeys.every(k => invoicePickerLineMap.get(k)?.checked);
    const wholeUsedElsewhere = docUsedMap.get(docId);

    // 伝票グループヘッダ行
    rowsHtml.push(`
      <tr style="background:#eef2ff; border-top:2px solid #cbd5e1; border-bottom:1px solid #c7d2fe;">
        <td style="padding:7px 8px; text-align:center;">
          <button type="button" class="btn btn-secondary btn-xs com-picker-toggle-doc" data-doc-id="${comEscape(docId)}"
            style="font-size:10px; padding:2px 5px; font-weight:700; ${allChecked ? 'background:#2563eb; color:#fff; border-color:#2563eb;' : ''}"
            title="この伝票の全明細を選択/解除">${allChecked ? '解除' : '全選'}</button>
        </td>
        <td colspan="5" style="padding:7px 10px;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              ${typeBadge}
              <span style="font-weight:800; color:#1e3a8a;">${comEscape(doc.docNumber || '-')}</span>
              <span style="font-size:11px; color:#475569;">${comEscape(doc.issueDate || '-')}</span>
              <span style="font-weight:700; color:#0f172a;">${comEscape(dispClient)}</span>
              ${dispEndUser ? `<span style="font-size:11px; color:#047857; font-weight:600;">(ユーザー: ${comEscape(dispEndUser)})</span>` : ''}
              ${doc.title ? `<span style="font-size:11px; color:#334155;">〔${comEscape(doc.title)}〕</span>` : ''}
              ${(wholeUsedElsewhere && wholeUsedElsewhere.length) ? `<span style="font-size:10px; font-weight:700; padding:1px 6px; border-radius:4px; background:#fef2f2; color:#dc2626; border:1px solid #fecaca;">⚠️ 伝票単位で引用済: ${comEscape(wholeUsedElsewhere.join(', '))}</span>` : ''}
            </div>
            <div style="font-size:11.5px; font-weight:800; color:#1e293b;">伝票税抜小計: ${comFmtYen(subtotalExTax)}（${docKeys.length}明細）</div>
          </div>
        </td>
      </tr>
    `);

    // 請求書の明細行ごとにレンダリング
    docKeys.forEach((key, lineOrder) => {
      const item = invoicePickerLineMap.get(key);
      if (!item) return;
      const isRate = item.calcType !== 'fixed';
      const estAmt = calcPickerItemCommission(item);
      const usedElsewhere = lineUsedMap.get(key);
      const inCurrent = currentLineKeys.has(key) || currentDocWholeIds.has(docId);

      let warnHtml = '';
      if (inCurrent) {
        warnHtml += `<span style="display:inline-block; font-size:10px; font-weight:700; padding:1px 5px; border-radius:4px; background:#dbeafe; color:#1d4ed8; margin-right:4px;">編集明細に追加済</span>`;
      }
      if (usedElsewhere && usedElsewhere.length > 0) {
        warnHtml += `<span style="display:inline-block; font-size:10px; font-weight:700; padding:1px 5px; border-radius:4px; background:#fef2f2; color:#dc2626; border:1px solid #fecaca;">⚠️ 他明細で引用済: ${comEscape(usedElsewhere.join(', '))}</span>`;
      }

      rowsHtml.push(`
        <tr class="com-picker-line-row" data-key="${comEscape(key)}" style="border-bottom:1px solid #e2e8f0; background:${item.checked ? '#f0fdf4' : '#ffffff'};">
          <td style="padding:7px 8px; text-align:center;">
            <input type="checkbox" class="com-picker-chk" data-key="${comEscape(key)}" ${item.checked ? 'checked' : ''} style="width:16px; height:16px; cursor:pointer;">
          </td>
          <td style="padding:7px 8px;">
            <div style="display:flex; align-items:baseline; gap:6px; flex-wrap:wrap;">
              <span style="font-size:10.5px; font-weight:700; color:#64748b; background:#f1f5f9; padding:1px 5px; border-radius:4px;">#${lineOrder + 1}</span>
              <span style="font-weight:700; color:#0f172a;">${comEscape(item.itemName)}</span>
              <span style="font-size:11px; color:#475569;">(${comEscape(item.quantity)}${comEscape(item.unit)} × ${comFmtYen(item.unitPrice)})</span>
              ${item.isDp5000 ? `<span style="font-size:10px; font-weight:700; padding:1px 5px; border-radius:4px; background:#f5f3ff; color:#6d28d9; border:1px solid #ddd6fe;">DP-5000 定額${comFmtYen(item.unitFixedAmount)}${item.qtyCount > 1 ? `×${item.qtyCount}` : ''}</span>` : ''}
            </div>
            ${item.itemNotes ? `<div style="font-size:11px; color:#64748b; margin-top:2px;">備考: ${comEscape(item.itemNotes)}</div>` : ''}
            ${warnHtml ? `<div style="margin-top:3px;">${warnHtml}</div>` : ''}
          </td>
          <td style="padding:7px 8px; text-align:right; font-weight:700; color:#0f172a;">
            ${comFmtYen(item.salesBase)}
          </td>
          <td style="padding:7px 6px;">
            <select class="form-input com-picker-calc-type" data-key="${comEscape(key)}" style="font-size:0.78rem; padding:4px 6px; font-weight:700;">
              <option value="rate" ${isRate ? 'selected' : ''}>定率 (%)</option>
              <option value="fixed" ${!isRate ? 'selected' : ''}>定額 (円)</option>
            </select>
          </td>
          <td style="padding:7px 6px;">
            <div style="display:flex; align-items:center; gap:4px;">
              <input type="number" class="form-input com-picker-val-input" data-key="${comEscape(key)}"
                value="${isRate ? item.ratePct : item.fixedAmount}"
                step="${isRate ? '0.1' : '500'}" min="0"
                style="font-size:0.82rem; padding:4px 6px; text-align:right; width:82px; font-weight:700;">
              <span class="com-picker-unit" style="font-size:11px; font-weight:700; color:#475569;">${isRate ? '%' : '円'}</span>
            </div>
          </td>
          <td style="padding:7px 8px; text-align:right; font-weight:800; color:${item.checked ? '#15803d' : '#334155'};" class="com-picker-preview-amt" data-key="${comEscape(key)}">
            ${comFmtYen(estAmt)}
          </td>
        </tr>
      `);
    });
  });

  tbody.innerHTML = rowsHtml.join('');
}

function applyBulkSettingToSelectedPickerLines(mode) {
  const rateVal = Number(document.getElementById('comPickerApplyRate')?.value ?? 10) || 0;
  const fixedVal = Math.round(Number(document.getElementById('comPickerApplyFixed')?.value ?? 0) || 0);
  let updated = 0;
  invoicePickerLineMap.forEach(item => {
    if (!item || !item.checked) return;
    item.calcType = mode;
    if (mode === 'rate') item.ratePct = rateVal;
    else item.fixedAmount = fixedVal;
    updated++;
  });
  if (updated === 0) {
    comNotify('一括設定を適用する明細にチェックを入れてください', 'warning');
    return;
  }
  renderCommissionInvoicePickerList();
  comNotify(`選択中の ${updated} 件に${mode === 'rate' ? `定率 ${rateVal}%` : `定額 ${comFmtYen(fixedVal)}`} を適用しました`, 'info');
}

function applySelectedInvoicesToCommission() {
  const selected = [];
  invoicePickerOrderedKeys.forEach(key => {
    const item = invoicePickerLineMap.get(key);
    if (item && item.checked) selected.push(item);
  });

  if (selected.length === 0) {
    comNotify('取り込む請求書明細にチェックを入れてください', 'warning');
    return;
  }

  if (!currentCommissionRecord) currentCommissionRecord = createEmptyCommissionRecord();
  if (!Array.isArray(currentCommissionRecord.lines)) currentCommissionRecord.lines = [];

  selected.forEach(item => {
    const qtyText = (item.quantity && item.quantity !== 1) ? ` × ${item.quantity}${item.unit || ''}` : '';
    const newLine = {
      id: `cln_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
      sourceType: 'invoice',
      docId: item.docId,
      docLineIndex: item.docLineIndex,
      docNumber: item.docNumber,
      issueDate: item.issueDate,
      clientName: item.clientName,
      endUserName: item.endUserName,
      itemSummary: `${item.itemName}${qtyText}`,
      salesBase: item.salesBase,
      calcType: item.calcType,
      ratePct: Number(item.ratePct) || 0,
      fixedAmount: Math.round(Number(item.fixedAmount) || 0),
      manualOverride: false,
      commissionAmount: 0
    };
    newLine.commissionAmount = calculateCommissionLineAmount(newLine);
    currentCommissionRecord.lines.push(newLine);
  });

  console.log('【営業マージン伝票明細引用】追加完了', { added: selected.length, lines: selected.map(s => ({ doc: s.docNumber, item: s.itemName, calcType: s.calcType })) });
  closeCommissionInvoicePicker();
  renderCommissionLinesTable();
  renderCommissionSummaryAndPreview();
  comNotify(`請求書明細から ${selected.length} 件を追加しました`, 'success');
}

function addManualCommissionLine() {
  if (!currentCommissionRecord) currentCommissionRecord = createEmptyCommissionRecord();
  if (!Array.isArray(currentCommissionRecord.lines)) currentCommissionRecord.lines = [];
  const defaultFixed = Number(currentCommissionRecord.defaultFixedAmount) || COMMISSION_DEFAULT_FIXED_DP5000;
  const defaultRate = Number(currentCommissionRecord.defaultRate) || COMMISSION_DEFAULT_RATE;
  const newLine = {
    id: `cln_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
    sourceType: 'manual',
    docId: '',
    docNumber: '',
    issueDate: currentCommissionRecord.paymentDate || comTodayStr(),
    clientName: '',
    itemSummary: '営業活動・紹介報酬',
    salesBase: 0,
    calcType: 'fixed',
    ratePct: defaultRate,
    fixedAmount: defaultFixed,
    manualOverride: false,
    commissionAmount: defaultFixed
  };
  currentCommissionRecord.lines.push(newLine);
  renderCommissionLinesTable();
  renderCommissionSummaryAndPreview();
}

// --------------------------------------------------------------------------
// イベントバインド＆初期化（イベント委譲で動的要素の無反応を完全防止）
// --------------------------------------------------------------------------
function bindCommissionEventsOnce() {
  if (commissionInitialized) return;
  commissionInitialized = true;

  // 静的ボタン
  document.getElementById('btnComNewRecord')?.addEventListener('click', () => {
    writeRecordToForm(createEmptyCommissionRecord());
    comNotify('新規支払明細エディタを開きました', 'info');
  });
  document.getElementById('btnComOpenAgentMaster')?.addEventListener('click', () => openCommissionAgentModal(null));
  document.getElementById('btnComQuickEditAgent')?.addEventListener('click', () => {
    const selectedId = document.getElementById('comInputAgentId')?.value || null;
    openCommissionAgentModal(selectedId);
  });
  document.getElementById('btnCloseComAgentModal')?.addEventListener('click', closeCommissionAgentModal);
  document.getElementById('btnComAgentReset')?.addEventListener('click', resetAgentModalForm);
  document.getElementById('btnComAgentSave')?.addEventListener('click', handleSaveCommissionAgent);

  document.getElementById('btnComPickInvoices')?.addEventListener('click', openCommissionInvoicePicker);
  document.getElementById('btnCloseComPickerModal')?.addEventListener('click', closeCommissionInvoicePicker);
  document.getElementById('btnComPickerBulkRate')?.addEventListener('click', () => applyBulkSettingToSelectedPickerLines('rate'));
  document.getElementById('btnComPickerBulkFixed')?.addEventListener('click', () => applyBulkSettingToSelectedPickerLines('fixed'));
  document.getElementById('btnComPickerClearSel')?.addEventListener('click', () => {
    invoicePickerLineMap.forEach(it => { if (it) it.checked = false; });
    renderCommissionInvoicePickerList();
  });
  document.getElementById('btnComPickerAddSelected')?.addEventListener('click', applySelectedInvoicesToCommission);
  document.getElementById('comPickerMonthFilter')?.addEventListener('change', renderCommissionInvoicePickerList);
  document.getElementById('comPickerSearchInput')?.addEventListener('input', renderCommissionInvoicePickerList);

  document.getElementById('btnComAddManualLine')?.addEventListener('click', addManualCommissionLine);
  document.getElementById('btnComSaveDraft')?.addEventListener('click', () => handleSaveCommissionRecord('draft'));
  document.getElementById('btnComConfirm')?.addEventListener('click', () => handleSaveCommissionRecord('paid'));
  document.getElementById('btnComUnconfirm')?.addEventListener('click', handleUnconfirmCommissionRecord);
  document.getElementById('btnComPrint')?.addEventListener('click', () => printCommissionStatement(null));

  // 履歴フィルタ
  document.getElementById('comHistoryMonthFilter')?.addEventListener('change', renderCommissionHistoryTable);
  document.getElementById('comHistorySearchInput')?.addEventListener('input', renderCommissionHistoryTable);
  document.getElementById('btnComHistoryClearFilter')?.addEventListener('click', () => {
    const m = document.getElementById('comHistoryMonthFilter');
    const q = document.getElementById('comHistorySearchInput');
    if (m) m.value = '';
    if (q) q.value = '';
    renderCommissionHistoryTable();
  });

  // 担当者ドロップダウン選択変更時：マスタ設定を自動反映
  document.getElementById('comInputAgentId')?.addEventListener('change', (e) => {
    const id = e.target.value;
    if (!id) return;
    const agent = typeof window.getCommissionAgentById === 'function' ? window.getCommissionAgentById(id) : null;
    if (agent) {
      applyAgentDefaultsToRecord(agent);
      writeRecordToForm(currentCommissionRecord);
      comNotify(`担当者「${agent.name}」の設定（税区分・源泉・口座）を反映しました`, 'info');
    }
  });

  // フォーム基本項目変更でリアルタイムプレビュー再描画
  [
    'comInputDocNumber', 'comInputTargetMonth', 'comInputPaymentDate',
    'comInputAgentName', 'comInputAgentCompany', 'comInputAgentBankInfo',
    'comInputAccountCode', 'comInputPaymentAccountCode', 'comInputSyncAccounting',
    'comInputTaxMode', 'comInputInvoiceType', 'comInputInvoiceNumber',
    'comInputWithholdingMode', 'comInputWithholdingBasis',
    'comInputWithholdingRate', 'comInputCustomWithholdingAmt', 'comInputNotes'
  ].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => {
      if (id === 'comInputWithholdingMode') toggleCustomWithholdingFields();
      renderCommissionSummaryAndPreview();
    });
    el.addEventListener('change', () => {
      if (id === 'comInputWithholdingMode') toggleCustomWithholdingFields();
      if (id === 'comInputTargetMonth' && currentCommissionRecord && !currentCommissionRecord.id) {
        const docInput = document.getElementById('comInputDocNumber');
        if (docInput) docInput.value = generateNextCommissionDocNumber(el.value);
      }
      renderCommissionSummaryAndPreview();
    });
  });

  // イベント委譲：動的要素（明細行・履歴行・担当者一覧・伝票ピッカー）
  document.addEventListener('input', (e) => {
    const lineInput = e.target.closest('.com-line-input');
    if (lineInput && currentCommissionRecord) {
      const idx = parseInt(lineInput.dataset.idx, 10);
      const field = lineInput.dataset.field;
      const line = currentCommissionRecord.lines[idx];
      if (!line) return;

      if (field === 'salesBase' || field === 'ratePct' || field === 'fixedAmount') {
        line[field] = Number(lineInput.value) || 0;
        if (!line.manualOverride) {
          line.commissionAmount = calculateCommissionLineAmount(line);
          const amtInput = document.querySelector(`.com-line-input[data-field="commissionAmount"][data-idx="${idx}"]`);
          if (amtInput) amtInput.value = line.commissionAmount;
        }
      } else if (field === 'commissionAmount') {
        line.manualOverride = true;
        line.commissionAmount = Math.round(Number(lineInput.value) || 0);
        lineInput.style.background = '#fef3c7';
      } else {
        line[field] = lineInput.value;
      }
      renderCommissionSummaryAndPreview();
      return;
    }

    // ピッカー内の値（% or 円）入力で支給見込額だけリアルタイム更新（フォーカス維持）
    const pickerValInput = e.target.closest('.com-picker-val-input');
    if (pickerValInput) {
      const key = pickerValInput.dataset.key;
      const item = invoicePickerLineMap.get(key);
      if (!item) return;
      const numVal = Number(pickerValInput.value) || 0;
      if (item.calcType === 'fixed') {
        item.fixedAmount = Math.round(numVal);
      } else {
        item.ratePct = numVal;
      }
      // 値を変更したら自動でチェックONにすると直感的
      if (!item.checked) {
        item.checked = true;
        const row = pickerValInput.closest('tr');
        const chk = row?.querySelector('.com-picker-chk');
        if (chk) chk.checked = true;
        if (row) row.style.background = '#f0fdf4';
      }
      const amtCell = document.querySelector(`.com-picker-preview-amt[data-key="${key}"]`);
      if (amtCell) {
        amtCell.textContent = comFmtYen(calcPickerItemCommission(item));
        amtCell.style.color = '#15803d';
      }
      updatePickerSelectionSummary();
    }
  });

  document.addEventListener('change', (e) => {
    const lineSelect = e.target.closest('.com-line-input[data-field="calcType"]');
    if (lineSelect && currentCommissionRecord) {
      const idx = parseInt(lineSelect.dataset.idx, 10);
      const line = currentCommissionRecord.lines[idx];
      if (!line) return;
      line.calcType = lineSelect.value;
      line.manualOverride = false;
      line.commissionAmount = calculateCommissionLineAmount(line);
      renderCommissionLinesTable();
      renderCommissionSummaryAndPreview();
      return;
    }

    const pickerTypeSel = e.target.closest('.com-picker-calc-type');
    if (pickerTypeSel) {
      const key = pickerTypeSel.dataset.key;
      const item = invoicePickerLineMap.get(key);
      if (!item) return;
      item.calcType = pickerTypeSel.value;
      if (!item.checked) item.checked = true;
      renderCommissionInvoicePickerList();
      return;
    }

    const chk = e.target.closest('.com-picker-chk');
    if (chk) {
      const key = chk.dataset.key;
      const item = invoicePickerLineMap.get(key);
      if (item) {
        item.checked = Boolean(chk.checked);
        const row = chk.closest('tr');
        if (row) row.style.background = item.checked ? '#f0fdf4' : '#ffffff';
        const amtCell = document.querySelector(`.com-picker-preview-amt[data-key="${key}"]`);
        if (amtCell) amtCell.style.color = item.checked ? '#15803d' : '#334155';
        updatePickerSelectionSummary();
      }
    }
  });

  document.addEventListener('click', (e) => {
    // 明細行削除
    const delLineBtn = e.target.closest('.com-remove-line');
    if (delLineBtn && currentCommissionRecord) {
      const idx = parseInt(delLineBtn.dataset.idx, 10);
      currentCommissionRecord.lines.splice(idx, 1);
      renderCommissionLinesTable();
      renderCommissionSummaryAndPreview();
      return;
    }

    // 手動上書き解除
    const resetOvBtn = e.target.closest('.com-reset-override');
    if (resetOvBtn && currentCommissionRecord) {
      const idx = parseInt(resetOvBtn.dataset.idx, 10);
      const line = currentCommissionRecord.lines[idx];
      if (line) {
        line.manualOverride = false;
        line.commissionAmount = calculateCommissionLineAmount(line);
        renderCommissionLinesTable();
        renderCommissionSummaryAndPreview();
      }
      return;
    }

    // 履歴一覧の操作
    const histEditBtn = e.target.closest('.com-hist-edit');
    if (histEditBtn) {
      const r = typeof window.getCommissionRecordById === 'function' ? window.getCommissionRecordById(histEditBtn.dataset.id) : null;
      if (r) {
        writeRecordToForm(r);
        document.getElementById('comEditorSection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }

    const histPrintBtn = e.target.closest('.com-hist-print');
    if (histPrintBtn) {
      const r = typeof window.getCommissionRecordById === 'function' ? window.getCommissionRecordById(histPrintBtn.dataset.id) : null;
      if (r) printCommissionStatement(r);
      return;
    }

    const histDelBtn = e.target.closest('.com-hist-del');
    if (histDelBtn) {
      const r = typeof window.getCommissionRecordById === 'function' ? window.getCommissionRecordById(histDelBtn.dataset.id) : null;
      if (!r) return;
      const msg = r.journalId
        ? `支払明細「${r.docNumber} (${r.agentName})」を削除しますか？\n※ 財務会計へ連動済みの仕訳も同時に削除されます。`
        : `支払明細「${r.docNumber} (${r.agentName})」を削除しますか？`;
      if (!confirm(msg)) return;
      console.log('【営業マージン削除】実行開始', { id: r.id, docNumber: r.docNumber, journalId: r.journalId });
      if (r.journalId && typeof window.deleteManualJournal === 'function') {
        window.deleteManualJournal(r.journalId);
      }
      if (typeof window.deleteCommissionRecord === 'function') {
        window.deleteCommissionRecord(r.id);
      }
      if (currentCommissionRecord && currentCommissionRecord.id === r.id) {
        writeRecordToForm(createEmptyCommissionRecord());
      }
      renderCommissionHistoryTable();
      comNotify(`支払明細「${r.docNumber}」を削除しました`, 'info');
      return;
    }

    // 担当者モーダル内の編集・削除
    const agEditBtn = e.target.closest('.com-agent-edit');
    if (agEditBtn) {
      loadAgentIntoModalForm(agEditBtn.dataset.id);
      renderCommissionAgentList();
      return;
    }

    const agDelBtn = e.target.closest('.com-agent-del');
    if (agDelBtn) {
      const a = typeof window.getCommissionAgentById === 'function' ? window.getCommissionAgentById(agDelBtn.dataset.id) : null;
      if (!a) return;
      if (!confirm(`外部営業担当「${a.name}」をマスタから削除しますか？`)) return;
      console.log('【外部営業担当削除】実行開始', { id: a.id, name: a.name });
      if (typeof window.deleteCommissionAgent === 'function') window.deleteCommissionAgent(a.id);
      if (editingAgentId === a.id) resetAgentModalForm();
      renderCommissionAgentList();
      populateAgentDropdown(currentCommissionRecord?.agentId || '');
      comNotify(`担当者「${a.name}」を削除しました`, 'info');
      return;
    }

    // 伝票グループ単位 全選択 / 解除
    const toggleDocBtn = e.target.closest('.com-picker-toggle-doc');
    if (toggleDocBtn) {
      const docId = toggleDocBtn.dataset.docId;
      const docKeys = invoicePickerOrderedKeys.filter(k => k.startsWith(`${docId}__`));
      const allChecked = docKeys.length > 0 && docKeys.every(k => invoicePickerLineMap.get(k)?.checked);
      docKeys.forEach(k => {
        const it = invoicePickerLineMap.get(k);
        if (it) it.checked = !allChecked;
      });
      renderCommissionInvoicePickerList();
      return;
    }

    // ピッカー行クリックでチェック反転（入力欄・select・checkbox直接操作時は除外）
    const pickerRow = e.target.closest('.com-picker-line-row');
    if (pickerRow && !e.target.closest('input, select, button')) {
      const key = pickerRow.dataset.key;
      const item = invoicePickerLineMap.get(key);
      const chk = pickerRow.querySelector('.com-picker-chk');
      if (item && chk) {
        item.checked = !item.checked;
        chk.checked = item.checked;
        pickerRow.style.background = item.checked ? '#f0fdf4' : '#ffffff';
        const amtCell = pickerRow.querySelector('.com-picker-preview-amt');
        if (amtCell) amtCell.style.color = item.checked ? '#15803d' : '#334155';
        updatePickerSelectionSummary();
      }
    }
  });
}

export function refreshCommissionView() {
  populateAgentDropdown(currentCommissionRecord?.agentId || '');
  renderCommissionHistoryTable();
  if (currentCommissionRecord) {
    renderCommissionLinesTable();
    renderCommissionSummaryAndPreview();
    updateCommissionStatusBar();
  }
}

export function initCommissionView() {
  console.log('【画面初期化】initCommissionView 実行開始');
  bindCommissionEventsOnce();
  if (!currentCommissionRecord) {
    currentCommissionRecord = createEmptyCommissionRecord();
  }
  writeRecordToForm(currentCommissionRecord);
  renderCommissionHistoryTable();

  // バックグラウンドで最新マスタ・明細を15秒クールダウンで同期
  const now = Date.now();
  if (now - (window._lastCommissionSyncAt || 0) >= 15000 && typeof window.syncCommissionWithServer === 'function') {
    window._lastCommissionSyncAt = now;
    window.syncCommissionWithServer().then(() => {
      refreshCommissionView();
    }).catch(() => { });
  }
}

if (typeof window !== 'undefined') {
  window.initCommissionView = initCommissionView;
  window.refreshCommissionView = refreshCommissionView;
  window.calculateCommissionLineAmount = calculateCommissionLineAmount;
  window.calculateCommissionSummary = calculateCommissionSummary;
  window.buildCommissionJournalPayload = buildCommissionJournalPayload;
  window.isDp5000CommissionTarget = isDp5000CommissionTarget;
  window.resolveDefaultCommissionRuleForItem = resolveDefaultCommissionRuleForItem;
  window.getConfirmedSalesInvoicesForPicker = getConfirmedSalesInvoicesForPicker;
  window.printCommissionStatement = printCommissionStatement;
  window.closeCommissionAgentModal = closeCommissionAgentModal;
  window.closeCommissionInvoicePicker = closeCommissionInvoicePicker;
}
