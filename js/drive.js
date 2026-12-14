/**
 * drive.js
 * 共有ドライブ（Dropbox風 フォルダ・PDFファイル共有）UI・通信コントローラ
 * Mac ⇄ Windows 間のフォルダごとD&Dアップロード・プレビュー・文字化け防止ZIP一括ダウンロードに対応
 */

const DRIVE_MAX_FILE_BYTES = 25 * 1024 * 1024;
const DRIVE_IGNORED_FILENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '__macosx']);

const driveState = {
  parentId: 'root',
  searchQuery: '',
  breadcrumbs: [{ id: 'root', name: '共有ドライブ' }],
  items: [],
  stats: { fileCount: 0, folderCount: 0, totalBytes: 0 },
  previewObjectUrl: '',
  previewEntry: null,
  initialized: false,
  isUploading: false
};

function driveEscapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function driveNotify(msg, type = 'info') {
  if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
    window.showToast(msg, type);
  } else {
    console.log(`[共有ドライブ通知:${type}]`, msg);
  }
}

function formatDriveBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function isDriveIgnoredName(name) {
  const norm = String(name || '').normalize('NFC').trim();
  if (!norm) return true;
  const low = norm.toLowerCase();
  return DRIVE_IGNORED_FILENAMES.has(low) || norm.startsWith('._');
}

function getDriveFileIcon(entry) {
  if (!entry) return '📎';
  if (entry.type === 'folder') return '📁';
  const name = String(entry.name || '').toLowerCase();
  const mime = String(entry.mimeType || '').toLowerCase();
  if (mime.includes('pdf') || name.endsWith('.pdf')) return '📕';
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(name)) return '🖼️';
  if (/\.(xlsx?|csv)$/i.test(name)) return '📊';
  if (/\.(docx?|txt|md)$/i.test(name)) return '📝';
  if (/\.zip$/i.test(name)) return '🗜️';
  return '📄';
}

function isDrivePreviewable(entry) {
  if (!entry || entry.type !== 'file') return false;
  const name = String(entry.name || '').toLowerCase();
  const mime = String(entry.mimeType || '').toLowerCase();
  return mime.includes('pdf') || name.endsWith('.pdf') ||
    mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/i.test(name);
}

async function driveFetch(path, options = {}, isRetry = false) {
  const tokenFn = (typeof window !== 'undefined' && typeof window.getFirebaseAuthToken === 'function')
    ? window.getFirebaseAuthToken
    : null;
  const token = tokenFn ? await tokenFn(isRetry) : null;
  const headers = new Headers(options.headers || {});
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
    headers.set('X-Firebase-Auth', token);
  }
  const url = path.startsWith('/') ? path : `/api/${path}`;
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers
  });
  if (res.status === 401 && !isRetry && tokenFn) {
    return driveFetch(path, options, true);
  }
  return res;
}

function renderDriveBreadcrumbs() {
  const el = document.getElementById('driveBreadcrumbs');
  if (!el) return;
  if (driveState.searchQuery) {
    el.innerHTML = `
      <button type="button" class="btn btn-secondary btn-sm drive-breadcrumb-btn" data-folder-id="root" style="padding: 3px 10px;">☁️ 共有ドライブ</button>
      <span style="color:#94a3b8;">›</span>
      <span style="color:#0369a1;">🔍 「${driveEscapeHtml(driveState.searchQuery)}」の検索結果</span>
    `;
    return;
  }
  el.innerHTML = driveState.breadcrumbs.map((c, idx) => {
    const isLast = idx === driveState.breadcrumbs.length - 1;
    const label = idx === 0 ? `☁️ ${driveEscapeHtml(c.name)}` : `📁 ${driveEscapeHtml(c.name)}`;
    const btn = isLast
      ? `<span style="color:#0f172a; padding: 3px 8px; background:#f1f5f9; border-radius:6px;">${label}</span>`
      : `<button type="button" class="btn btn-secondary btn-sm drive-breadcrumb-btn" data-folder-id="${driveEscapeHtml(c.id)}" style="padding: 3px 10px;">${label}</button>`;
    return idx === 0 ? btn : `<span style="color:#94a3b8;">›</span>${btn}`;
  }).join('');
}

function renderDriveStats() {
  const el = document.getElementById('driveStatsSummary');
  if (!el) return;
  const s = driveState.stats || { fileCount: 0, folderCount: 0, totalBytes: 0 };
  el.textContent = `全体: フォルダ ${s.folderCount}件 / ファイル ${s.fileCount}件 (${formatDriveBytes(s.totalBytes)})`;
}

function renderDriveItemsTable() {
  const container = document.getElementById('driveItemsContainer');
  if (!container) return;
  const items = Array.isArray(driveState.items) ? driveState.items : [];

  if (items.length === 0) {
    container.innerHTML = `
      <div style="padding: 40px 20px; text-align: center; color: #64748b;">
        <div style="font-size: 2rem; margin-bottom: 8px;">📂</div>
        <div style="font-size: 0.95rem; font-weight: 700; color: #334155;">
          ${driveState.searchQuery ? '該当するファイル・フォルダが見つかりません' : 'このフォルダは空です'}
        </div>
        <div style="font-size: 0.8rem; margin-top: 4px;">
          上のドロップエリアへ PDF ファイルやフォルダごとドラッグ＆ドロップして追加できます。
        </div>
      </div>
    `;
    return;
  }

  const rowsHtml = items.map(item => {
    const icon = getDriveFileIcon(item);
    const isFolder = item.type === 'folder';
    const safeId = driveEscapeHtml(item.id);
    const safeName = driveEscapeHtml(item.name);
    const sizeText = isFolder ? 'フォルダ' : formatDriveBytes(item.size);
    const updatedText = item.updatedAt
      ? String(item.updatedAt).replace('T', ' ').slice(0, 16)
      : '-';
    const subPathHtml = (driveState.searchQuery && item.pathLabel)
      ? `<div style="font-size: 0.72rem; color: #64748b; margin-top: 2px;">📍 ${driveEscapeHtml(item.pathLabel)}</div>`
      : '';

    const nameCellHtml = isFolder
      ? `<button type="button" class="drive-open-folder-btn" data-id="${safeId}" style="background:none; border:none; padding:0; text-align:left; cursor:pointer; font-weight:800; color:#0369a1; font-size:0.92rem;">${icon} ${safeName}</button>`
      : `<span style="font-weight:700; color:#0f172a; font-size:0.9rem;">${icon} ${safeName}</span>`;

    const actionBtnsHtml = isFolder
      ? `
        <button type="button" class="btn btn-secondary btn-sm drive-zip-btn" data-id="${safeId}" data-name="${safeName}" title="このフォルダをZIP一括ダウンロード" style="border-color:#10b981; color:#047857; background:#ecfdf5; font-weight:700;">📦 ZIP</button>
        <button type="button" class="btn btn-secondary btn-sm drive-rename-btn" data-id="${safeId}" data-name="${safeName}" title="名前変更">✏️</button>
        <button type="button" class="btn btn-secondary btn-sm drive-delete-btn" data-id="${safeId}" data-name="${safeName}" data-type="folder" title="フォルダを削除" style="color:#b91c1c;">🗑️</button>
      `
      : `
        ${isDrivePreviewable(item) ? `<button type="button" class="btn btn-secondary btn-sm drive-preview-btn" data-id="${safeId}" data-name="${safeName}" data-mime="${driveEscapeHtml(item.mimeType || '')}" style="border-color:#93c5fd; color:#1d4ed8; background:#eff6ff; font-weight:700;">👁️ 開く</button>` : ''}
        <button type="button" class="btn btn-primary btn-sm drive-download-btn" data-id="${safeId}" data-name="${safeName}">⬇️ DL</button>
        <button type="button" class="btn btn-secondary btn-sm drive-rename-btn" data-id="${safeId}" data-name="${safeName}" title="名前変更">✏️</button>
        <button type="button" class="btn btn-secondary btn-sm drive-delete-btn" data-id="${safeId}" data-name="${safeName}" data-type="file" title="削除" style="color:#b91c1c;">🗑️</button>
      `;

    return `
      <tr style="border-bottom: 1px solid #f1f5f9;">
        <td style="padding: 11px 14px;">${nameCellHtml}${subPathHtml}</td>
        <td style="padding: 11px 12px; font-size: 0.82rem; color: #475569; white-space: nowrap;">${sizeText}</td>
        <td style="padding: 11px 12px; font-size: 0.8rem; color: #64748b; white-space: nowrap;">${driveEscapeHtml(updatedText)}</td>
        <td style="padding: 11px 14px; text-align: right; white-space: nowrap;">
          <div style="display: inline-flex; gap: 6px; align-items: center;">${actionBtnsHtml}</div>
        </td>
      </tr>
    `;
  }).join('');

  container.innerHTML = `
    <div style="overflow-x: auto;">
      <table style="width: 100%; border-collapse: collapse; font-size: 0.88rem;">
        <thead>
          <tr style="background: #f8fafc; border-bottom: 1px solid #e2e8f0; text-align: left; color: #475569; font-size: 0.78rem;">
            <th style="padding: 10px 14px;">名前</th>
            <th style="padding: 10px 12px; width: 110px;">サイズ</th>
            <th style="padding: 10px 12px; width: 150px;">更新日時</th>
            <th style="padding: 10px 14px; width: 260px; text-align: right;">操作</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
}

export async function refreshSharedDriveList(targetParentId = null) {
  if (targetParentId !== null) {
    driveState.parentId = targetParentId || 'root';
  }
  console.log('【共有ドライブ】一覧取得開始', { parentId: driveState.parentId, q: driveState.searchQuery });
  try {
    const params = new URLSearchParams({
      parentId: driveState.parentId || 'root',
      q: driveState.searchQuery || ''
    });
    const res = await driveFetch(`/api/drive/list?${params.toString()}`, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    driveState.parentId = data.parentId || 'root';
    driveState.breadcrumbs = Array.isArray(data.breadcrumbs) ? data.breadcrumbs : [{ id: 'root', name: '共有ドライブ' }];
    driveState.items = Array.isArray(data.items) ? data.items : [];
    driveState.stats = data.stats || { fileCount: 0, folderCount: 0, totalBytes: 0 };
    renderDriveBreadcrumbs();
    renderDriveStats();
    renderDriveItemsTable();
    console.log('【共有ドライブ】一覧取得完了', { count: driveState.items.length, stats: driveState.stats });
  } catch (err) {
    console.error('【共有ドライブ】一覧取得エラー:', err);
    driveNotify(`共有ドライブの読み込みに失敗しました: ${err.message}`, 'danger');
  }
}

async function createDriveFolderPrompt() {
  const raw = prompt('新しいフォルダ名を入力してください:', '');
  if (raw === null) return;
  const name = raw.normalize('NFC').trim();
  if (!name || isDriveIgnoredName(name)) {
    driveNotify('有効なフォルダ名を入力してください', 'warning');
    return;
  }
  console.log('【共有ドライブ】フォルダ作成開始', { parentId: driveState.parentId, name });
  try {
    const res = await driveFetch('/api/drive/folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentId: driveState.parentId, name })
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'フォルダ作成失敗');
    console.log('【共有ドライブ】フォルダ作成完了', data.entry);
    driveNotify(data.created ? `フォルダ「${name}」を作成しました` : `フォルダ「${name}」は既に存在します`, 'success');
    driveState.searchQuery = '';
    const searchInput = document.getElementById('driveSearchInput');
    if (searchInput) searchInput.value = '';
    await refreshSharedDriveList(driveState.parentId);
  } catch (err) {
    console.error('【共有ドライブ】フォルダ作成エラー:', err);
    driveNotify(`フォルダ作成エラー: ${err.message}`, 'danger');
  }
}

function updateDriveUploadProgress(done, total, labelText) {
  const wrap = document.getElementById('driveUploadProgressWrap');
  const bar = document.getElementById('driveUploadProgressBar');
  const textEl = document.getElementById('driveUploadProgressText');
  const pctEl = document.getElementById('driveUploadProgressPct');
  if (!wrap || !bar || !textEl || !pctEl) return;
  wrap.style.display = 'block';
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  bar.style.width = `${pct}%`;
  textEl.textContent = labelText || `${done} / ${total} 完了`;
  pctEl.textContent = `${pct}%`;
}

function hideDriveUploadProgress() {
  const wrap = document.getElementById('driveUploadProgressWrap');
  if (wrap) wrap.style.display = 'none';
}

async function uploadDriveEntriesList(uploadQueue) {
  if (driveState.isUploading) {
    driveNotify('現在アップロード処理中です。完了までお待ちください。', 'warning');
    return;
  }
  const filtered = uploadQueue.filter(item => item && item.file && !isDriveIgnoredName(item.file.name));
  const emptyFolders = uploadQueue.filter(item => item && item.isEmptyFolder && Array.isArray(item.segments) && item.segments.length > 0);
  if (filtered.length === 0 && emptyFolders.length === 0) {
    driveNotify('アップロード対象の有効なファイルが見つかりませんでした', 'warning');
    return;
  }

  driveState.isUploading = true;
  const baseParentId = driveState.parentId || 'root';
  const folderIdCache = new Map();
  folderIdCache.set('', baseParentId);

  const ensureFolderSegments = async (segments) => {
    const cleanSegs = (segments || []).map(s => String(s || '').normalize('NFC').trim()).filter(s => s && !isDriveIgnoredName(s));
    const key = cleanSegs.join('/');
    if (folderIdCache.has(key)) return folderIdCache.get(key);
    const res = await driveFetch('/api/drive/ensure-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseParentId, segments: cleanSegs })
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'フォルダ構成作成エラー');
    folderIdCache.set(key, data.folderId);
    return data.folderId;
  };

  let successCount = 0;
  let errorMessages = [];
  const total = filtered.length;
  console.log('【共有ドライブ】一括アップロード開始', { baseParentId, fileCount: total, emptyFolderCount: emptyFolders.length });

  try {
    for (const ef of emptyFolders) {
      await ensureFolderSegments(ef.segments);
    }

    for (let i = 0; i < total; i++) {
      const { file, segments } = filtered[i];
      const cleanName = String(file.name || '').normalize('NFC').trim();
      updateDriveUploadProgress(i, total, `アップロード中 (${i + 1}/${total}): ${cleanName}`);

      if (file.size > DRIVE_MAX_FILE_BYTES) {
        errorMessages.push(`${cleanName}: 25MB上限超過`);
        continue;
      }

      try {
        const targetFolderId = await ensureFolderSegments(segments);
        const qs = new URLSearchParams({
          parentId: targetFolderId,
          name: cleanName,
          mimeType: file.type || ''
        });
        const res = await driveFetch(`/api/drive/upload?${qs.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
          body: file
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
        if (!data.skipped) successCount++;
      } catch (err) {
        errorMessages.push(`${cleanName}: ${err.message}`);
      }
    }

    updateDriveUploadProgress(total, total, `完了: ${successCount}件アップロードしました`);
    setTimeout(() => hideDriveUploadProgress(), 1600);
    console.log('【共有ドライブ】一括アップロード完了', { successCount, errors: errorMessages });

    if (errorMessages.length > 0) {
      driveNotify(`${successCount}件完了 / ${errorMessages.length}件失敗: ${errorMessages[0]}`, 'warning');
    } else {
      driveNotify(`${successCount}件のファイルをアップロードしました！`, 'success');
    }
    await refreshSharedDriveList(baseParentId);
  } finally {
    driveState.isUploading = false;
  }
}

async function readAllDirectoryEntries(dirReader) {
  const all = [];
  while (true) {
    const batch = await new Promise((resolve, reject) => {
      dirReader.readEntries(resolve, reject);
    });
    if (!batch || batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function collectDroppedEntry(entry, segments, outList) {
  if (!entry) return;
  const cleanName = String(entry.name || '').normalize('NFC').trim();
  if (isDriveIgnoredName(cleanName)) return;

  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    outList.push({ file, segments: [...segments] });
  } else if (entry.isDirectory) {
    const nextSegments = [...segments, cleanName];
    const children = await readAllDirectoryEntries(entry.createReader());
    if (children.length === 0) {
      outList.push({ isEmptyFolder: true, segments: nextSegments });
    } else {
      for (const child of children) {
        await collectDroppedEntry(child, nextSegments, outList);
      }
    }
  }
}

async function handleDriveDropEvent(e) {
  e.preventDefault();
  e.stopPropagation();
  const dz = document.getElementById('driveDropZone');
  if (dz) dz.style.borderColor = '#93c5fd';

  const dt = e.dataTransfer;
  if (!dt) return;
  const uploadQueue = [];

  if (dt.items && dt.items.length > 0 && typeof dt.items[0].webkitGetAsEntry === 'function') {
    const entries = [];
    for (let i = 0; i < dt.items.length; i++) {
      const ent = dt.items[i].webkitGetAsEntry();
      if (ent) entries.push(ent);
    }
    for (const ent of entries) {
      await collectDroppedEntry(ent, [], uploadQueue);
    }
  } else if (dt.files && dt.files.length > 0) {
    Array.from(dt.files).forEach(file => {
      const rel = String(file.webkitRelativePath || '');
      const parts = rel ? rel.split('/').filter(Boolean) : [];
      const segments = parts.length > 1 ? parts.slice(0, -1) : [];
      uploadQueue.push({ file, segments });
    });
  }

  await uploadDriveEntriesList(uploadQueue);
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = String(filename || 'download').normalize('NFC');
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function downloadDriveFile(entryId, filename) {
  console.log('【共有ドライブ】ファイルダウンロード開始', { entryId, filename });
  try {
    const res = await driveFetch(`/api/drive/file/${encodeURIComponent(entryId)}?mode=download`);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const errObj = await res.json(); msg = errObj.error || msg; } catch (_) {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    triggerBlobDownload(blob, filename);
    console.log('【共有ドライブ】ファイルダウンロード完了', { entryId, size: blob.size });
  } catch (err) {
    console.error('【共有ドライブ】ダウンロードエラー:', err);
    driveNotify(`ダウンロードに失敗しました: ${err.message}`, 'danger');
  }
}

async function downloadDriveFolderZip(folderId, folderName) {
  const zipName = `${String(folderName || '共有ドライブ').normalize('NFC')}.zip`;
  console.log('【共有ドライブ】ZIP一括ダウンロード開始', { folderId, zipName });
  driveNotify('ZIPファイルを作成しています...', 'info');
  try {
    const res = await driveFetch('/api/drive/zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: folderId || 'root' })
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const errObj = await res.json(); msg = errObj.error || msg; } catch (_) {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    triggerBlobDownload(blob, zipName);
    console.log('【共有ドライブ】ZIP一括ダウンロード完了', { folderId, zipSize: blob.size });
    driveNotify(`「${zipName}」をダウンロードしました`, 'success');
  } catch (err) {
    console.error('【共有ドライブ】ZIPエラー:', err);
    driveNotify(`ZIP一括ダウンロードに失敗しました: ${err.message}`, 'danger');
  }
}

function closeDrivePreviewModal() {
  const modal = document.getElementById('drivePreviewModal');
  const body = document.getElementById('drivePreviewBody');
  if (modal) modal.classList.remove('active');
  if (body) body.innerHTML = '';
  if (driveState.previewObjectUrl) {
    URL.revokeObjectURL(driveState.previewObjectUrl);
    driveState.previewObjectUrl = '';
  }
  driveState.previewEntry = null;
}

async function openDrivePreviewModal(entryId, filename, mimeType) {
  console.log('【共有ドライブ】プレビュー開始', { entryId, filename, mimeType });
  const modal = document.getElementById('drivePreviewModal');
  const titleEl = document.getElementById('drivePreviewTitle');
  const bodyEl = document.getElementById('drivePreviewBody');
  if (!modal || !titleEl || !bodyEl) return;

  closeDrivePreviewModal();
  driveState.previewEntry = { id: entryId, name: filename };
  titleEl.textContent = filename;
  bodyEl.innerHTML = '<div style="color:#cbd5e1; font-weight:700;">読み込み中...</div>';
  modal.classList.add('active');

  try {
    const res = await driveFetch(`/api/drive/file/${encodeURIComponent(entryId)}?mode=inline`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    driveState.previewObjectUrl = objUrl;
    const isPdf = String(mimeType || blob.type || '').toLowerCase().includes('pdf') || filename.toLowerCase().endsWith('.pdf');
    if (isPdf) {
      bodyEl.innerHTML = `<iframe src="${objUrl}" style="width:100%; height:100%; border:none; background:#ffffff;"></iframe>`;
    } else {
      bodyEl.innerHTML = `<img src="${objUrl}" alt="${driveEscapeHtml(filename)}" style="max-width:100%; max-height:100%; object-fit:contain; padding:12px;">`;
    }
    console.log('【共有ドライブ】プレビュー表示完了', { entryId, size: blob.size });
  } catch (err) {
    console.error('【共有ドライブ】プレビューエラー:', err);
    bodyEl.innerHTML = `<div style="color:#fca5a5; font-weight:700; padding:24px;">プレビュー表示に失敗しました: ${driveEscapeHtml(err.message)}</div>`;
  }
}

async function renameDriveEntryPrompt(entryId, currentName) {
  const nextRaw = prompt('新しい名前を入力してください:', currentName);
  if (nextRaw === null) return;
  const newName = nextRaw.normalize('NFC').trim();
  if (!newName || newName === currentName || isDriveIgnoredName(newName)) return;

  console.log('【共有ドライブ】名前変更開始', { entryId, newName });
  try {
    const res = await driveFetch('/api/drive/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: entryId, name: newName })
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || '変更失敗');
    console.log('【共有ドライブ】名前変更完了', data.entry);
    driveNotify(`「${newName}」に変更しました`, 'success');
    await refreshSharedDriveList(driveState.parentId);
  } catch (err) {
    console.error('【共有ドライブ】名前変更エラー:', err);
    driveNotify(`名前変更に失敗しました: ${err.message}`, 'danger');
  }
}

async function deleteDriveEntryConfirm(entryId, name, type) {
  const warnMsg = type === 'folder'
    ? `フォルダ「${name}」とその中身をすべて削除しますか？`
    : `ファイル「${name}」を削除しますか？`;
  if (!confirm(warnMsg)) return;

  console.log('【共有ドライブ】削除開始', { entryId, name, type });
  try {
    const res = await driveFetch('/api/drive/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: entryId })
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || '削除失敗');
    console.log('【共有ドライブ】削除完了', data);
    driveNotify(`「${name}」を削除しました`, 'success');
    await refreshSharedDriveList(driveState.parentId);
  } catch (err) {
    console.error('【共有ドライブ】削除エラー:', err);
    driveNotify(`削除に失敗しました: ${err.message}`, 'danger');
  }
}

function bindSharedDriveGlobalEvents() {
  if (driveState.initialized || typeof document === 'undefined') return;
  driveState.initialized = true;

  // イベント委譲（動的再描画要素・ボタン全般）
  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;

    if (target.closest('#btnDriveNewFolder')) {
      createDriveFolderPrompt();
      return;
    }
    if (target.closest('#btnDrivePickFolder')) {
      document.getElementById('driveFolderInput')?.click();
      return;
    }
    if (target.closest('#btnDrivePickFiles') || target.closest('#driveDropZone')) {
      document.getElementById('driveFilesInput')?.click();
      return;
    }
    if (target.closest('#btnDriveDownloadFolderZip')) {
      const curCrumb = driveState.breadcrumbs[driveState.breadcrumbs.length - 1];
      downloadDriveFolderZip(driveState.parentId, curCrumb ? curCrumb.name : '共有ドライブ');
      return;
    }
    if (target.closest('#btnDriveRefresh')) {
      refreshSharedDriveList(driveState.parentId);
      return;
    }
    if (target.closest('#btnCloseDrivePreviewModal')) {
      closeDrivePreviewModal();
      return;
    }
    if (target.closest('#btnDrivePreviewDownload') && driveState.previewEntry) {
      downloadDriveFile(driveState.previewEntry.id, driveState.previewEntry.name);
      return;
    }

    const breadcrumbBtn = target.closest('.drive-breadcrumb-btn');
    if (breadcrumbBtn) {
      driveState.searchQuery = '';
      const searchInput = document.getElementById('driveSearchInput');
      if (searchInput) searchInput.value = '';
      refreshSharedDriveList(breadcrumbBtn.dataset.folderId || 'root');
      return;
    }

    const openFolderBtn = target.closest('.drive-open-folder-btn');
    if (openFolderBtn) {
      driveState.searchQuery = '';
      const searchInput = document.getElementById('driveSearchInput');
      if (searchInput) searchInput.value = '';
      refreshSharedDriveList(openFolderBtn.dataset.id || 'root');
      return;
    }

    const previewBtn = target.closest('.drive-preview-btn');
    if (previewBtn) {
      openDrivePreviewModal(previewBtn.dataset.id, previewBtn.dataset.name, previewBtn.dataset.mime);
      return;
    }

    const downloadBtn = target.closest('.drive-download-btn');
    if (downloadBtn) {
      downloadDriveFile(downloadBtn.dataset.id, downloadBtn.dataset.name);
      return;
    }

    const zipBtn = target.closest('.drive-zip-btn');
    if (zipBtn) {
      downloadDriveFolderZip(zipBtn.dataset.id, zipBtn.dataset.name);
      return;
    }

    const renameBtn = target.closest('.drive-rename-btn');
    if (renameBtn) {
      renameDriveEntryPrompt(renameBtn.dataset.id, renameBtn.dataset.name);
      return;
    }

    const deleteBtn = target.closest('.drive-delete-btn');
    if (deleteBtn) {
      deleteDriveEntryConfirm(deleteBtn.dataset.id, deleteBtn.dataset.name, deleteBtn.dataset.type);
    }
  });

  // ファイル／フォルダ選択 input の change 委譲
  document.addEventListener('change', async (e) => {
    const target = e.target;
    if (!target) return;
    if (target.id === 'driveFolderInput' || target.id === 'driveFilesInput') {
      const files = Array.from(target.files || []);
      target.value = '';
      if (files.length === 0) return;
      const queue = files.map(file => {
        const rel = String(file.webkitRelativePath || '');
        const parts = rel ? rel.split('/').filter(Boolean) : [];
        const segments = parts.length > 1 ? parts.slice(0, -1) : [];
        return { file, segments };
      });
      await uploadDriveEntriesList(queue);
    }
  });

  // 検索入力のデバウンス処理
  let searchTimer = null;
  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'driveSearchInput') {
      const val = String(e.target.value || '').trim();
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        driveState.searchQuery = val;
        refreshSharedDriveList(driveState.parentId);
      }, 250);
    }
  });

  // ドロップゾーンおよびドライブ画面全体の D&D 保護
  document.addEventListener('dragover', (e) => {
    const screen = document.getElementById('driveViewScreen');
    if (!screen || !screen.classList.contains('active')) return;
    e.preventDefault();
    const dz = document.getElementById('driveDropZone');
    if (dz && e.target && (e.target.id === 'driveDropZone' || dz.contains(e.target))) {
      dz.style.borderColor = '#0284c7';
      dz.style.background = '#e0f2fe';
    }
  });

  document.addEventListener('dragleave', (e) => {
    const dz = document.getElementById('driveDropZone');
    if (dz && e.target === dz) {
      dz.style.borderColor = '#93c5fd';
      dz.style.background = 'linear-gradient(180deg, #f8fbff 0%, #eff6ff 100%)';
    }
  });

  document.addEventListener('drop', (e) => {
    const screen = document.getElementById('driveViewScreen');
    if (!screen || !screen.classList.contains('active')) return;
    const dz = document.getElementById('driveDropZone');
    if (dz) {
      dz.style.borderColor = '#93c5fd';
      dz.style.background = 'linear-gradient(180deg, #f8fbff 0%, #eff6ff 100%)';
    }
    handleDriveDropEvent(e);
  });
}

export function initSharedDriveView() {
  bindSharedDriveGlobalEvents();
  refreshSharedDriveList(driveState.parentId || 'root');
}

if (typeof window !== 'undefined') {
  window.initSharedDriveView = initSharedDriveView;
  window.refreshSharedDriveList = refreshSharedDriveList;
  window.closeDrivePreviewModal = closeDrivePreviewModal;
  window.isDriveIgnoredName = isDriveIgnoredName;
}
