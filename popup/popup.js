/**
 * Popup Controller — Smart Form Autofill (Bilingual AR / EN)
 */

import {
  getAllData,
  saveSettings,
  upsertPage,
  upsertFieldOnPage,
  deleteFieldFromPage,
  formatVariablePreview
} from '../shared/storage.js';
import {
  findMatchingPages,
  buildDefaultPattern,
  MATCH_TYPES
} from '../shared/url-matcher.js';
import { setLang, getLang, t } from '../shared/i18n.js';

let activeTab = null;
let appData = null;
let licenseStatus = null;
let matchedPages = [];
let selectedPageId = null;
let attachedFiles = [];
let scannedFieldsCache = [];
let toastTimer = null;
let qeMode = 'static';
let qeEditingField = null;

const $ = (id) => document.getElementById(id);

const TRASH_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';

const EDIT_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>';

document.addEventListener('DOMContentLoaded', init);

async function init() {
  bindEvents();

  appData = await getAllData();
  applyLanguage(appData.settings?.language || 'ar');

  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs[0] || null;
  } catch {
    activeTab = null;
  }

  const licResp = await chrome.runtime.sendMessage({ type: 'GET_LICENSE_STATUS' });
  licenseStatus = licResp?.licenseStatus || { active: false, reason: 'missing', deviceId: '' };

  if (!licenseStatus.active) {
    renderActivationGate(licenseStatus);
    return;
  }

  renderLicenseFooterPill(licenseStatus);

  const url = activeTab?.url || '';
  if (
    !activeTab ||
    !url ||
    url.startsWith('chrome://') ||
    url.startsWith('edge://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('extension://') ||
    url.startsWith('about:')
  ) {
    $('unsupported-view').classList.remove('hidden');
    return;
  }

  await reloadState();
}

function applyLanguage(lang) {
  setLang(lang);
  $('btn-lang-toggle').textContent = t('langSwitch');
  if (licenseStatus) {
    if (!licenseStatus.active) renderActivationGate(licenseStatus);
    else renderLicenseFooterPill(licenseStatus);
  }
  if (matchedPages.length > 0 && licenseStatus?.active) {
    renderMatchedPage();
  }
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t('justNow');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('minsAgo', { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t('hoursAgo', { n: diffHr });
  return t('daysAgo', { n: Math.floor(diffHr / 24) });
}

function renderActivationGate(status) {
  $('activation-view').classList.remove('hidden');
  $('unsupported-view').classList.add('hidden');
  $('new-page-view').classList.add('hidden');
  $('matched-page-view').classList.add('hidden');
  $('footer-license-pill').classList.add('hidden');

  $('popup-device-id').textContent = status.deviceId || '—';
  const iconBox = document.querySelector('#activation-view .act-icon');
  if (status.reason === 'expired') {
    $('act-title').textContent = t('actExpiredTitle');
    $('act-subtitle').textContent = t('actExpiredSub');
    iconBox?.classList.add('expired');
  } else {
    $('act-title').textContent = t('actTitle');
    $('act-subtitle').textContent = t('actSub');
    iconBox?.classList.remove('expired');
  }
}

function renderLicenseFooterPill(status) {
  const pill = $('footer-license-pill');
  if (!status?.active) {
    pill.classList.add('hidden');
    return;
  }
  pill.classList.remove('hidden');
  pill.classList.toggle('warn', status.daysLeft <= 5);
  pill.textContent = t('daysLeftPill', { days: status.daysLeft });
}

async function reloadState() {
  appData = await getAllData();
  const url = activeTab.url;
  matchedPages = findMatchingPages(appData.pages, url, { includeDisabled: true });

  if (matchedPages.length === 0) {
    $('matched-page-view').classList.add('hidden');
    $('new-page-view').classList.remove('hidden');
    $('new-page-name').value = (activeTab.title || '').slice(0, 60) || t('newPageBtn');
    $('new-page-pattern').value = buildDefaultPattern(url);
    $('new-page-match').value = MATCH_TYPES.PREFIX;
    return;
  }

  $('new-page-view').classList.add('hidden');
  $('matched-page-view').classList.remove('hidden');

  if (!selectedPageId || !matchedPages.some((p) => p.id === selectedPageId)) {
    selectedPageId = matchedPages[0].id;
  }

  renderMatchedPage();
}

function getSelectedPage() {
  return matchedPages.find((p) => p.id === selectedPageId) || matchedPages[0] || null;
}

function renderMatchedPage() {
  const select = $('matched-page-select');
  select.innerHTML = matchedPages
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}" ${p.id === selectedPageId ? 'selected' : ''}>${escapeHtml(p.name)}${p.enabled === false ? ` (${t('disabled')})` : ''}</option>`
    )
    .join('');

  const page = getSelectedPage();
  if (!page) return;

  $('toggle-autofill-load').checked = Boolean(page.autoFillOnLoad);

  const fields = page.fields || [];
  const enabledFields = fields.filter((f) => f.enabled !== false);
  const aiFields = enabledFields.filter((f) => f.mode === 'ai');
  const staticFields = enabledFields.filter((f) => f.mode !== 'ai');

  $('fields-count').textContent = String(fields.length);

  const pills = [];
  if (aiFields.length > 0) pills.push(`<span class="pill pill-ai">${t('pillAi')}: ${aiFields.length}</span>`);
  if (staticFields.length > 0) pills.push(`<span class="pill pill-static">${t('pillStatic')}: ${staticFields.length}</span>`);
  if (pills.length === 0) pills.push(`<span class="pill pill-muted">${t('empty')}</span>`);
  $('fill-summary-badges').innerHTML = pills.join('');

  const cacheEntry = appData.pageCache?.[page.id];
  const cacheBar = $('cache-bar');
  if (cacheEntry && cacheEntry.extractedCount > 0) {
    const timeAgo = formatRelativeTime(cacheEntry.updatedAt);
    const src = cacheEntry.sourceNames?.[0] ? ` • ${cacheEntry.sourceNames[0]}` : '';
    $('cache-meta-text').textContent =
      t('cacheMeta', { count: cacheEntry.extractedCount, time: timeAgo }) + src;
    cacheBar.classList.remove('hidden');
  } else {
    cacheBar.classList.add('hidden');
  }

  const aiUploadBlock = $('ai-upload-block');
  if (aiFields.length > 0) {
    aiUploadBlock.classList.remove('hidden');
    const hasKey = Boolean(appData.settings?.geminiApiKey?.trim());
    $('api-key-warning').classList.toggle('hidden', hasKey);
  } else {
    aiUploadBlock.classList.add('hidden');
  }

  const fillBtn = $('btn-fill-unified');
  const fillLabel = $('btn-fill-label');
  fillBtn.disabled = enabledFields.length === 0;
  if (enabledFields.length === 0) {
    fillLabel.textContent = t('addFieldsFirst');
  } else if (aiFields.length > 0 && staticFields.length > 0) {
    fillLabel.textContent = t('fillNowBtn', { count: enabledFields.length });
  } else if (aiFields.length > 0) {
    fillLabel.textContent = t('fillAiBtn', { count: aiFields.length });
  } else {
    fillLabel.textContent = t('fillStaticBtn', { count: staticFields.length });
  }

  renderFieldsList(page);
}

function renderFieldsList(page) {
  const container = $('fields-list');
  const fields = page.fields || [];
  const varMap = new Map((appData.variables || []).map((v) => [v.id, v]));

  if (fields.length === 0) {
    container.innerHTML = `<div class="empty-muted">${escapeHtml(t('noFieldsHint'))}</div>`;
    return;
  }

  container.innerHTML = fields
    .map((f) => {
      let pillClass = 'pill-static';
      let pillText = t('pillStatic');
      let preview = f.staticValue || '—';

      if (f.mode === 'variable') {
        pillClass = 'pill-variable';
        pillText = t('pillVariable');
        const v = varMap.get(f.variableId);
        preview = v ? `${v.label}: ${formatVariablePreview(v)}` : '—';
      } else if (f.mode === 'ai') {
        pillClass = 'pill-ai';
        pillText = t('pillAi');
        preview = f.aiPrompt || f.label;
      }

      return `
        <div class="field-item ${f.enabled === false ? 'disabled' : ''}" data-field-id="${escapeHtml(f.id)}">
          <div class="field-info">
            <div class="field-name">
              <span>${escapeHtml(f.label)}</span>
              <span class="pill ${pillClass}">${escapeHtml(pillText)}</span>
            </div>
            <div class="field-val" title="${escapeHtml(preview)}">${escapeHtml(preview)}</div>
          </div>
          <div class="field-actions">
            <input type="checkbox" class="field-toggle" ${f.enabled !== false ? 'checked' : ''} />
            <button class="edit-btn" title="${escapeHtml(t('edit'))}">${EDIT_SVG}</button>
            <button class="del-btn" title="${escapeHtml(t('delete'))}">${TRASH_SVG}</button>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.field-item').forEach((row) => {
    const fieldId = row.dataset.fieldId;
    row.querySelector('.field-toggle').addEventListener('change', async (e) => {
      const targetField = page.fields.find((f) => f.id === fieldId);
      if (!targetField) return;
      targetField.enabled = e.target.checked;
      await upsertPage(page);
      await reloadState();
    });
    row.querySelector('.edit-btn').addEventListener('click', () => {
      const targetField = page.fields.find((f) => f.id === fieldId);
      if (targetField) openQuickEditField(targetField);
    });
    row.querySelector('.del-btn').addEventListener('click', async () => {
      await deleteFieldFromPage(page.id, fieldId);
      showToast(t('fieldDeleted'), 'success');
      await reloadState();
    });
  });
}

function setQuickEditMode(mode) {
  qeMode = mode;
  document.querySelectorAll('.qe-mode-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === mode);
  });
  $('qe-pane-static').classList.toggle('hidden', mode !== 'static');
  $('qe-pane-variable').classList.toggle('hidden', mode !== 'variable');
  $('qe-pane-ai').classList.toggle('hidden', mode !== 'ai');
}

function openQuickEditField(field) {
  qeEditingField = field;
  $('qe-field-id').value = field.id;
  $('qe-label').value = field.label || '';
  $('qe-ai-prompt').value = field.aiPrompt || '';

  const isDate =
    field.fieldType === 'date' || Boolean(field.expectedFormat && /d|m|y/i.test(field.expectedFormat));
  $('qe-date-chips').classList.toggle('hidden', !isDate);

  const staticWrap = $('qe-static-wrap');
  if (Array.isArray(field.options) && field.options.length > 0) {
    const optsHtml = field.options
      .map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.text || o.value)}</option>`)
      .join('');
    staticWrap.innerHTML = `<select id="qe-static-val">${optsHtml}</select>`;
    if (field.staticValue) $('qe-static-val').value = field.staticValue;
  } else if (field.fieldType === 'checkbox') {
    staticWrap.innerHTML = `
      <select id="qe-static-val">
        <option value="true">${escapeHtml(t('checkboxChecked'))}</option>
        <option value="false">${escapeHtml(t('checkboxUnchecked'))}</option>
      </select>`;
    $('qe-static-val').value = field.staticValue || 'true';
  } else {
    staticWrap.innerHTML = `<input type="text" id="qe-static-val" value="${escapeHtml(field.staticValue || '')}" placeholder="${escapeHtml(t('staticValPh'))}" />`;
  }

  const varSel = $('qe-var-id');
  const vars = appData.variables || [];
  if (vars.length === 0) {
    varSel.innerHTML = `<option value="">${escapeHtml(t('noSavedVars'))}</option>`;
  } else {
    varSel.innerHTML = vars
      .map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)} (${escapeHtml(formatVariablePreview(v))})</option>`)
      .join('');
    if (field.variableId) varSel.value = field.variableId;
  }

  setQuickEditMode(field.mode || 'static');
  $('edit-field-drawer').classList.remove('hidden');
}

async function saveQuickEditField() {
  const page = getSelectedPage();
  if (!page || !qeEditingField) return;

  const label = $('qe-label').value.trim() || qeEditingField.label;
  const staticVal = $('qe-static-val')?.value ?? '';
  const varId = $('qe-var-id')?.value ?? '';
  const aiPrompt = $('qe-ai-prompt').value.trim();

  await upsertFieldOnPage(page.id, {
    ...qeEditingField,
    label,
    mode: qeMode,
    staticValue: qeMode === 'static' ? staticVal : '',
    variableId: qeMode === 'variable' ? varId : '',
    aiPrompt: qeMode === 'ai' ? aiPrompt || label : ''
  });

  $('edit-field-drawer').classList.add('hidden');
  qeEditingField = null;
  showToast(t('fieldUpdated'), 'success');
  await reloadState();
}

function bindEvents() {
  $('btn-lang-toggle').addEventListener('click', async () => {
    const next = getLang() === 'ar' ? 'en' : 'ar';
    await saveSettings({ language: next });
    applyLanguage(next);
  });

  $('btn-open-help').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
  });

  $('btn-open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('btn-unsupported-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('footer-license-pill').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#license') });
  });

  $('btn-copy-device-id').addEventListener('click', () => {
    const id = $('popup-device-id').textContent.trim();
    if (id) navigator.clipboard.writeText(id).then(() => showToast(t('deviceIdCopied'), 'success'));
  });

  $('btn-activate-popup').addEventListener('click', async () => {
    const code = $('popup-license-input').value.trim();
    const errEl = $('act-error');
    const btn = $('btn-activate-popup');
    errEl.classList.add('hidden');
    if (!code) {
      errEl.textContent = t('enterLicenseErr');
      errEl.classList.remove('hidden');
      return;
    }
    btn.disabled = true;
    btn.textContent = t('activating');
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'ACTIVATE_LICENSE', code });
      if (!resp?.ok) throw new Error(resp?.error);
      licenseStatus = resp.licenseStatus;
      $('activation-view').classList.add('hidden');
      renderLicenseFooterPill(licenseStatus);
      showToast(t('activatedToast', { days: licenseStatus.daysLeft }), 'success');
      const url = activeTab?.url || '';
      if (
        !activeTab ||
        !url ||
        url.startsWith('chrome://') ||
        url.startsWith('edge://') ||
        url.startsWith('chrome-extension://') ||
        url.startsWith('extension://') ||
        url.startsWith('about:')
      ) {
        $('unsupported-view').classList.remove('hidden');
      } else {
        await reloadState();
      }
    } catch (err) {
      errEl.textContent = err?.message || t('invalidLicenseErr');
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = t('activateBtn');
    }
  });

  $('btn-goto-api-settings').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#ai') });
  });

  $('btn-manage-page').addEventListener('click', () => {
    const page = getSelectedPage();
    const hash = page ? `#pages/${encodeURIComponent(page.id)}` : '#pages';
    chrome.tabs.create({ url: chrome.runtime.getURL(`options/options.html${hash}`) });
  });

  $('btn-add-only').addEventListener('click', async () => {
    const created = await createCurrentPageFromForm();
    if (created) {
      selectedPageId = created.id;
      showToast(t('pageAdded'), 'success');
      await reloadState();
    }
  });

  $('btn-add-and-pick').addEventListener('click', async () => {
    const created = await createCurrentPageFromForm();
    if (created) {
      selectedPageId = created.id;
      await startPickerOnActiveTab(created.id, created.name);
    }
  });

  $('btn-add-another-rule').addEventListener('click', () => {
    $('matched-page-view').classList.add('hidden');
    $('new-page-view').classList.remove('hidden');
    $('new-page-name').value = `${(activeTab.title || 'Page').slice(0, 45)} (2)`;
    $('new-page-pattern').value = buildDefaultPattern(activeTab.url);
    $('new-page-match').value = MATCH_TYPES.EXACT;
  });

  $('matched-page-select').addEventListener('change', (e) => {
    selectedPageId = e.target.value;
    renderMatchedPage();
  });

  $('toggle-autofill-load').addEventListener('change', async (e) => {
    const page = getSelectedPage();
    if (!page) return;
    page.autoFillOnLoad = e.target.checked;
    await upsertPage(page);
    showToast(page.autoFillOnLoad ? t('autoFillEnabled') : t('autoFillDisabled'), 'success');
  });

  $('btn-pick-field').addEventListener('click', async () => {
    const page = getSelectedPage();
    await startPickerOnActiveTab(page?.id || null, page?.name || activeTab.title);
  });

  $('btn-scan-fields').addEventListener('click', openScanDrawer);
  $('btn-close-scan').addEventListener('click', () => $('scan-drawer').classList.add('hidden'));
  $('btn-save-scanned').addEventListener('click', saveScannedFields);

  $('btn-close-edit-field').addEventListener('click', () => $('edit-field-drawer').classList.add('hidden'));
  $('btn-save-edit-field').addEventListener('click', saveQuickEditField);
  document.querySelectorAll('.qe-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setQuickEditMode(btn.dataset.mode));
  });
  document.querySelectorAll('#qe-date-chips .qe-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const inp = $('qe-static-val');
      if (inp) inp.value = chip.dataset.val;
    });
  });

  $('btn-refill-cache').addEventListener('click', runRefillFromCache);
  $('btn-clear-cache').addEventListener('click', runClearCache);

  const dropzone = $('ai-dropzone');
  const fileInput = $('ai-file-input');

  fileInput.addEventListener('change', async (e) => {
    await addFiles(Array.from(e.target.files || []));
    fileInput.value = '';
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    await addFiles(Array.from(e.dataTransfer?.files || []));
  });

  document.addEventListener('paste', async (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageFiles = items
      .filter((i) => i.type.startsWith('image/'))
      .map((i) => i.getAsFile())
      .filter(Boolean);
    if (imageFiles.length > 0) {
      await addFiles(imageFiles);
      showToast(t('pastedImage'), 'success');
    }
  });

  $('btn-fill-unified').addEventListener('click', runUnifiedFill);
}

async function createCurrentPageFromForm() {
  const name = $('new-page-name').value.trim() || activeTab.title || t('newPageBtn');
  const urlPattern = $('new-page-pattern').value.trim() || buildDefaultPattern(activeTab.url);
  const matchType = $('new-page-match').value || MATCH_TYPES.PREFIX;

  return upsertPage({
    name,
    urlPattern,
    matchType,
    enabled: true,
    autoFillOnLoad: false,
    showFloatingButton: true,
    fields: []
  });
}

async function startPickerOnActiveTab(pageId, defaultPageName) {
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'START_PICKER_ON_TAB',
      tabId: activeTab.id,
      pageId,
      defaultPageName
    });
    if (!resp?.ok) throw new Error(resp?.error);
    window.close();
  } catch (err) {
    showToast(err?.message || 'Error', 'error');
  }
}

async function openScanDrawer() {
  const page = getSelectedPage();
  if (!page) return;

  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'SCAN_TAB_FIELDS',
      tabId: activeTab.id
    });
    if (!resp?.ok) throw new Error(resp?.error);

    scannedFieldsCache = resp.fields || [];
    const existingSelectors = new Set((page.fields || []).map((f) => f.selector));
    const listEl = $('scan-list');

    if (scannedFieldsCache.length === 0) {
      listEl.innerHTML = `<div class="empty-muted" style="padding:24px;">${escapeHtml(t('noVisibleFields'))}</div>`;
    } else {
      listEl.innerHTML = scannedFieldsCache
        .map((f, idx) => {
          const already = existingSelectors.has(f.selector);
          const optInfo = f.options?.length ? ` (${f.options.length})` : '';
          return `
            <div class="scan-row" data-idx="${idx}">
              <div class="scan-row-top">
                <label class="scan-row-check">
                  <input type="checkbox" class="scan-check" ${already ? 'disabled' : ''} />
                  <span>${escapeHtml(f.label)}</span>
                </label>
                <span class="pill pill-muted">${already ? escapeHtml(t('alreadyAdded')) : escapeHtml(f.fieldType + optInfo)}</span>
              </div>
              ${
                already
                  ? ''
                  : `
                <div class="scan-controls">
                  <select class="scan-mode">
                    <option value="ai">${escapeHtml(t('modeAi'))}</option>
                    <option value="static">${escapeHtml(t('modeStatic'))}</option>
                    <option value="variable">${escapeHtml(t('modeVariable'))}</option>
                  </select>
                  <input type="text" class="scan-val" value="${escapeHtml(f.currentValue || '')}" placeholder="${escapeHtml(t('staticValPh'))}" />
                </div>
              `
              }
            </div>
          `;
        })
        .join('');
    }

    $('scan-drawer').classList.remove('hidden');
  } catch (err) {
    showToast(err?.message || 'Error', 'error');
  }
}

async function saveScannedFields() {
  const page = getSelectedPage();
  if (!page) return;

  const rows = Array.from($('scan-list').querySelectorAll('.scan-row'));
  let added = 0;

  for (const row of rows) {
    const checkbox = row.querySelector('.scan-check');
    if (!checkbox || !checkbox.checked || checkbox.disabled) continue;

    const idx = Number(row.dataset.idx);
    const scanned = scannedFieldsCache[idx];
    if (!scanned) continue;

    const mode = row.querySelector('.scan-mode')?.value || 'ai';
    const rawInput = row.querySelector('.scan-val')?.value.trim() || '';

    await upsertFieldOnPage(page.id, {
      label: scanned.label,
      selector: scanned.selector,
      fallbackSelectors: scanned.fallbackSelectors || [],
      fieldType: scanned.fieldType || 'text',
      expectedFormat: scanned.expectedFormat || '',
      options: scanned.options || [],
      mode,
      staticValue: mode === 'static' ? rawInput : '',
      variableId: mode === 'variable' ? appData.variables?.[0]?.id || '' : '',
      aiPrompt: mode === 'ai' ? rawInput || scanned.label : '',
      enabled: true
    });
    added++;
  }

  $('scan-drawer').classList.add('hidden');
  if (added > 0) {
    showToast(`${t('savedToast')} (${added})`, 'success');
    await reloadState();
  }
}

async function addFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith('image/') && file.type !== 'application/pdf') {
      showToast(`${t('unsupportedFile')}: ${file.name}`, 'error');
      continue;
    }
    const base64Data = await readAsBase64(file);
    attachedFiles.push({
      name: file.name || `image_${Date.now()}.png`,
      mimeType: file.type || 'image/jpeg',
      base64Data
    });
  }
  renderAttachedFiles();
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      resolve(str.includes(',') ? str.split(',')[1] : str);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function renderAttachedFiles() {
  const container = $('attached-files-list');
  if (attachedFiles.length === 0) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  container.classList.remove('hidden');
  container.innerHTML = attachedFiles
    .map(
      (f, idx) => `
      <div class="file-chip">
        <span>${escapeHtml(f.name)}</span>
        <button type="button" data-idx="${idx}">×</button>
      </div>`
    )
    .join('');

  container.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      attachedFiles.splice(Number(btn.dataset.idx), 1);
      renderAttachedFiles();
    });
  });
}

async function runRefillFromCache() {
  const page = getSelectedPage();
  if (!page) return;
  const btn = $('btn-refill-cache');
  btn.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'FILL_FROM_CACHE',
      tabId: activeTab.id,
      pageId: page.id,
      includeStatic: true
    });
    if (!resp?.ok) throw new Error(resp?.error);
    const filled = resp.fillResult?.filledCount || 0;
    const statusEl = $('fill-status');
    statusEl.className = 'status-box success';
    statusEl.textContent = t('refilledCacheStatus', { count: filled });
    statusEl.classList.remove('hidden');
    showToast(t('refilledCacheStatus', { count: filled }), 'success');
  } catch (err) {
    showToast(err?.message || 'Error', 'error');
  } finally {
    btn.disabled = false;
  }
}

async function runClearCache() {
  const page = getSelectedPage();
  if (!page) return;
  try {
    await chrome.runtime.sendMessage({ type: 'CLEAR_PAGE_CACHE', pageId: page.id });
    showToast(t('cacheCleared'), 'success');
    await reloadState();
  } catch (err) {
    showToast(err?.message || 'Error', 'error');
  }
}

async function runUnifiedFill() {
  const page = getSelectedPage();
  if (!page) return;

  const enabledFields = (page.fields || []).filter((f) => f.enabled !== false);
  const aiFields = enabledFields.filter((f) => f.mode === 'ai');
  const extraText = $('ai-extra-text')?.value.trim() || '';
  const hasAiInput = attachedFiles.length > 0 || Boolean(extraText);

  const btn = $('btn-fill-unified');
  const labelEl = $('btn-fill-label');
  const statusEl = $('fill-status');
  const prevLabel = labelEl.textContent;

  btn.disabled = true;
  if (aiFields.length > 0 && hasAiInput) {
    labelEl.textContent = t('analyzingProgress');
    statusEl.className = 'status-box';
    statusEl.textContent = t('analyzingStatus');
    statusEl.classList.remove('hidden');
  } else {
    labelEl.textContent = t('fillingProgress');
  }

  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'FILL_PAGE_UNIFIED',
      tabId: activeTab.id,
      pageId: page.id,
      files: attachedFiles,
      extraText,
      includeStatic: true
    });

    if (!resp?.ok) throw new Error(resp?.error);

    const filled = resp.fillResult?.filledCount || 0;
    statusEl.className = 'status-box success';
    statusEl.textContent = resp.aiSkippedNoInput
      ? t('filledStaticStatus', { count: filled })
      : t('filledAllStatus', { count: filled });
    statusEl.classList.remove('hidden');
    showToast(statusEl.textContent, 'success');
    await reloadState();
  } catch (err) {
    statusEl.className = 'status-box error';
    statusEl.textContent = err?.message || 'Error';
    statusEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    labelEl.textContent = prevLabel;
  }
}

function showToast(msg, type = 'info') {
  const el = $('popup-toast');
  el.textContent = msg;
  el.className = `toast ${type}`;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
