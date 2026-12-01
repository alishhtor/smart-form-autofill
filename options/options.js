/**
 * Options Page Controller — Smart Form Autofill (Bilingual AR / EN, Customer-Friendly)
 */

import {
  getAllData,
  saveSettings,
  upsertPage,
  deletePage,
  upsertFieldOnPage,
  deleteFieldFromPage,
  upsertVariable,
  deleteVariable,
  clearPageCache,
  clearAllPageCaches,
  exportConfig,
  importConfig,
  formatVariablePreview,
  generateComplexUniqueNumber,
  FALLBACK_GEMINI_MODELS,
  generateId
} from '../shared/storage.js';
import { MATCH_TYPES } from '../shared/url-matcher.js';
import { setLang, getLang, t } from '../shared/i18n.js';

let state = {
  settings: {},
  pages: [],
  variables: [],
  pageCache: {}
};
let selectedPageId = null;
let currentFieldMode = 'static';
let currentVarKind = 'single';
let toastTimer = null;
let discoverDebounceTimer = null;
let lastDiscoveredKey = '';

const $ = (id) => document.getElementById(id);

document.addEventListener('DOMContentLoaded', init);

async function init() {
  bindNavigation();
  bindPagesEvents();
  bindVariablesEvents();
  bindAiEvents();
  bindGeneralEvents();
  bindLicenseEvents();

  await reloadData();
  applyLanguage(state.settings?.language || 'ar');
  await refreshLicenseTab();
  applyUrlHash();

  if (
    state.settings.geminiApiKey?.trim() &&
    (!Array.isArray(state.settings.discoveredModels) || state.settings.discoveredModels.length === 0)
  ) {
    discoverModelsFromApi(state.settings.geminiApiKey.trim(), { silent: true });
  }
}

function applyLanguage(lang) {
  setLang(lang);
  $('btn-opt-lang').textContent = t('langSwitch');
  $('gen-language').value = getLang();
  renderPagesList();
  renderSelectedPageEditor();
  renderVariablesList();
  renderAiSettings();
  refreshLicenseTab(false);
}

async function reloadData() {
  state = await getAllData();
  renderPagesList();
  renderSelectedPageEditor();
  renderVariablesList();
  renderAiSettings();
  renderGeneralSettings();
}

function applyUrlHash() {
  const hash = (window.location.hash || '').replace(/^#/, '');
  if (!hash) return;
  const [tab, param] = hash.split('/');
  if (['pages', 'variables', 'ai', 'general', 'license'].includes(tab)) {
    switchTab(tab);
  }
  if (tab === 'pages' && param) {
    const decoded = decodeURIComponent(param);
    if (state.pages.some((p) => p.id === decoded)) {
      selectedPageId = decoded;
      renderPagesList();
      renderSelectedPageEditor();
    }
  }
}

function bindNavigation() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btn-opt-lang').addEventListener('click', async () => {
    const next = getLang() === 'ar' ? 'en' : 'ar';
    await saveSettings({ language: next });
    state.settings.language = next;
    applyLanguage(next);
  });

  $('btn-opt-guide').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
  });
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
}

/* =========================================================================
 * Tab 1: Pages & Fields
 * ========================================================================= */

function bindPagesEvents() {
  $('pages-search').addEventListener('input', renderPagesList);

  $('btn-new-page').addEventListener('click', async () => {
    const created = await upsertPage({
      name: t('newPageBtn'),
      urlPattern: 'https://example.com/form',
      matchType: MATCH_TYPES.PREFIX,
      enabled: true,
      autoFillOnLoad: false,
      showFloatingButton: true,
      fields: []
    });
    selectedPageId = created.id;
    await reloadData();
    showToast(t('pageAdded'), 'success');
  });

  $('btn-save-page-meta').addEventListener('click', async () => {
    const page = state.pages.find((p) => p.id === selectedPageId);
    if (!page) return;
    page.name = $('edit-page-name').value.trim() || t('newPageBtn');
    page.urlPattern = $('edit-page-url').value.trim();
    page.matchType = $('edit-page-match').value;
    page.enabled = $('edit-page-enabled').checked;
    page.autoFillOnLoad = $('edit-page-autofill').checked;
    page.showFloatingButton = $('edit-page-floating').checked;

    await upsertPage(page);
    await reloadData();
    showToast(t('savedToast'), 'success');
  });

  $('btn-clear-this-cache').addEventListener('click', async () => {
    if (!selectedPageId) return;
    await clearPageCache(selectedPageId);
    await reloadData();
    showToast(t('cacheCleared'), 'success');
  });

  $('btn-duplicate-page').addEventListener('click', async () => {
    const page = state.pages.find((p) => p.id === selectedPageId);
    if (!page) return;
    const copy = {
      ...structuredClone(page),
      id: generateId('page'),
      name: `${page.name} (2)`,
      fields: (page.fields || []).map((f) => ({ ...f, id: generateId('fld') }))
    };
    const saved = await upsertPage(copy);
    selectedPageId = saved.id;
    await reloadData();
    showToast(t('duplicatedToast'), 'success');
  });

  $('btn-delete-page').addEventListener('click', async () => {
    const page = state.pages.find((p) => p.id === selectedPageId);
    if (!page) return;
    if (!confirm(t('deletePageConfirm', { name: page.name }))) return;
    await deletePage(page.id);
    selectedPageId = null;
    await reloadData();
    showToast(t('deletedToast'), 'success');
  });

  $('btn-add-field-manual').addEventListener('click', () => openFieldModal(null));
  $('field-modal-close').addEventListener('click', closeFieldModal);
  $('btn-cancel-field').addEventListener('click', closeFieldModal);
  $('btn-save-field').addEventListener('click', saveFieldFromModal);

  document.querySelectorAll('#field-modal .mode-pill').forEach((btn) => {
    btn.addEventListener('click', () => setFieldModalMode(btn.dataset.mode));
  });
}

function renderPagesList() {
  const query = ($('pages-search').value || '').trim().toLowerCase();
  const listEl = $('pages-list');

  const filtered = state.pages.filter(
    (p) =>
      !query ||
      (p.name || '').toLowerCase().includes(query) ||
      (p.urlPattern || '').toLowerCase().includes(query)
  );

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="muted" style="text-align:center;padding:24px 8px;">${escapeHtml(t('noPagesYet'))}</div>`;
    return;
  }

  if (!selectedPageId || !state.pages.some((p) => p.id === selectedPageId)) {
    selectedPageId = filtered[0].id;
  }

  listEl.innerHTML = filtered
    .map((p) => {
      const total = (p.fields || []).length;
      const aiCount = (p.fields || []).filter((f) => f.mode === 'ai').length;
      const hasCache = Boolean(state.pageCache?.[p.id]?.extractedCount);
      return `
        <div class="page-list-item ${p.id === selectedPageId ? 'active' : ''}" data-id="${escapeHtml(p.id)}">
          <div class="page-item-title">
            <span>${escapeHtml(p.name)}</span>
            ${p.enabled === false ? `<span class="badge badge-muted">${escapeHtml(t('disabled'))}</span>` : ''}
          </div>
          <div class="page-item-url">${escapeHtml(p.urlPattern)}</div>
          <div class="page-item-meta">
            <span class="badge badge-static">${total}</span>
            ${aiCount > 0 ? `<span class="badge badge-ai">AI: ${aiCount}</span>` : ''}
            ${p.autoFillOnLoad ? `<span class="badge badge-auto">Auto</span>` : ''}
            ${hasCache ? `<span class="badge badge-cache">Cache</span>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.page-list-item').forEach((item) => {
    item.addEventListener('click', () => {
      selectedPageId = item.dataset.id;
      renderPagesList();
      renderSelectedPageEditor();
    });
  });
}

function renderSelectedPageEditor() {
  const page = state.pages.find((p) => p.id === selectedPageId);
  if (!page) {
    $('page-editor-empty').classList.remove('hidden');
    $('page-editor').classList.add('hidden');
    return;
  }

  $('page-editor-empty').classList.add('hidden');
  $('page-editor').classList.remove('hidden');

  $('edit-page-name').value = page.name || '';
  $('edit-page-url').value = page.urlPattern || '';
  $('edit-page-match').value = page.matchType || MATCH_TYPES.PREFIX;
  $('edit-page-enabled').checked = page.enabled !== false;
  $('edit-page-autofill').checked = Boolean(page.autoFillOnLoad);
  $('edit-page-floating').checked = page.showFloatingButton !== false;

  const hasCache = Boolean(state.pageCache?.[page.id]?.extractedCount);
  $('btn-clear-this-cache').classList.toggle('hidden', !hasCache);

  const fields = page.fields || [];
  $('editor-fields-count').textContent = String(fields.length);
  const container = $('editor-fields-list');
  const varMap = new Map(state.variables.map((v) => [v.id, v]));

  if (fields.length === 0) {
    container.innerHTML = `<div class="muted" style="text-align:center;padding:20px;">${escapeHtml(t('noFieldsYet'))}</div>`;
    return;
  }

  container.innerHTML = fields
    .map((f) => {
      let badge = `<span class="badge badge-static">${escapeHtml(t('pillStatic'))}</span>`;
      let detail = escapeHtml(f.staticValue || '—');

      if (f.mode === 'variable') {
        badge = `<span class="badge badge-variable">${escapeHtml(t('pillVariable'))}</span>`;
        const v = varMap.get(f.variableId);
        detail = v ? `${escapeHtml(v.label)}: ${escapeHtml(formatVariablePreview(v))}` : '—';
      } else if (f.mode === 'ai') {
        badge = `<span class="badge badge-ai">${escapeHtml(t('pillAi'))}</span>`;
        detail = escapeHtml(f.aiPrompt || f.label);
      }

      return `
        <div class="editor-field-card ${f.enabled === false ? 'disabled' : ''}" data-fid="${escapeHtml(f.id)}">
          <div class="ef-main">
            <div class="ef-title">
              <span>${escapeHtml(f.label)}</span>
              ${badge}
            </div>
            <div class="ef-detail">${detail}</div>
          </div>
          <div class="row-actions">
            <button class="btn btn-outline btn-sm btn-edit-fld">${escapeHtml(t('edit'))}</button>
            <button class="btn btn-danger-outline btn-sm btn-del-fld">${escapeHtml(t('delete'))}</button>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.editor-field-card').forEach((card) => {
    const fid = card.dataset.fid;
    const field = fields.find((f) => f.id === fid);
    card.querySelector('.btn-edit-fld').addEventListener('click', () => openFieldModal(field));
    card.querySelector('.btn-del-fld').addEventListener('click', async () => {
      if (!confirm(t('deleteFieldConfirm', { name: field.label }))) return;
      await deleteFieldFromPage(page.id, fid);
      await reloadData();
      showToast(t('deletedToast'), 'success');
    });
  });
}

function setFieldModalMode(mode) {
  currentFieldMode = mode;
  document.querySelectorAll('#field-modal .mode-pill').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === mode);
  });
  $('fld-pane-static').classList.toggle('hidden', mode !== 'static');
  $('fld-pane-variable').classList.toggle('hidden', mode !== 'variable');
  $('fld-pane-ai').classList.toggle('hidden', mode !== 'ai');
}

function openFieldModal(field) {
  $('field-modal-title').textContent = field ? field.label : t('addFieldBtn');
  $('fld-id').value = field?.id || '';
  $('fld-label').value = field?.label || '';
  $('fld-type').value = field?.fieldType || 'text';
  $('fld-selector').value = field?.selector || '';
  $('fld-static-val').value = field?.staticValue || '';
  $('fld-ai-prompt').value = field?.aiPrompt || '';
  $('fld-enabled').checked = field ? field.enabled !== false : true;

  const varSel = $('fld-var-id');
  if (state.variables.length === 0) {
    varSel.innerHTML = `<option value="">${escapeHtml(t('noSavedVars'))}</option>`;
  } else {
    varSel.innerHTML = state.variables
      .map(
        (v) =>
          `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)} (${escapeHtml(formatVariablePreview(v))})</option>`
      )
      .join('');
    if (field?.variableId) varSel.value = field.variableId;
  }

  setFieldModalMode(field?.mode || 'static');
  $('field-modal').classList.remove('hidden');
}

function closeFieldModal() {
  $('field-modal').classList.add('hidden');
}

async function saveFieldFromModal() {
  if (!selectedPageId) return;
  const selector = $('fld-selector').value.trim();
  const label = $('fld-label').value.trim();
  if (!label || !selector) {
    showToast('CSS Selector & Name required', 'error');
    return;
  }

  const page = state.pages.find((p) => p.id === selectedPageId);
  const existing = (page?.fields || []).find((f) => f.id === $('fld-id').value);

  await upsertFieldOnPage(selectedPageId, {
    ...(existing || {}),
    id: $('fld-id').value || undefined,
    label,
    fieldType: $('fld-type').value,
    selector,
    mode: currentFieldMode,
    staticValue: currentFieldMode === 'static' ? $('fld-static-val').value : '',
    variableId: currentFieldMode === 'variable' ? $('fld-var-id').value : '',
    aiPrompt: currentFieldMode === 'ai' ? $('fld-ai-prompt').value.trim() : '',
    enabled: $('fld-enabled').checked
  });

  closeFieldModal();
  await reloadData();
  showToast(t('savedToast'), 'success');
}

/* =========================================================================
 * Tab 2: Saved Values
 * ========================================================================= */

function bindVariablesEvents() {
  $('btn-new-variable').addEventListener('click', () => openVarModal(null));
  $('var-modal-close').addEventListener('click', closeVarModal);
  $('btn-cancel-var').addEventListener('click', closeVarModal);
  $('btn-save-var').addEventListener('click', saveVarFromModal);

  document.querySelectorAll('.var-kind-pill').forEach((btn) => {
    btn.addEventListener('click', () => setVarModalKind(btn.dataset.kind));
  });

  $('btn-preview-phone').addEventListener('click', refreshPhoneSample);
  $('var-phone-prefixes').addEventListener('input', refreshPhoneSample);
  $('var-phone-length').addEventListener('input', refreshPhoneSample);

  $('btn-add-starter-vars').addEventListener('click', async () => {
    const isEn = getLang() === 'en';
    const starters = [
      { label: isEn ? 'Fixed Amount' : 'مبلغ البيع', kind: 'single', value: '3000', category: isEn ? 'Finance' : 'مالي' },
      {
        label: isEn ? 'Random Phone (77/78)' : 'رقم هاتف عشوائي (77/78)',
        kind: 'random_phone',
        prefixes: ['77', '78'],
        digitLength: 10,
        category: isEn ? 'Auto' : 'توليد تلقائي'
      },
      {
        label: isEn ? 'Travel Purpose (Random)' : 'الغاية من السفر (عشوائي)',
        kind: 'random_list',
        items: isEn ? ['Travel', 'Tourism', 'Medical'] : ['السفر', 'السياحة', 'العلاج'],
        category: isEn ? 'Lists' : 'قوائم'
      }
    ];
    for (const item of starters) await upsertVariable(item);
    await reloadData();
    showToast(t('savedToast'), 'success');
  });
}

function parsePrefixesInput() {
  return ($('var-phone-prefixes').value || '77, 78')
    .split(/[,،\s/]+/)
    .map((s) => s.replace(/\D/g, ''))
    .filter(Boolean);
}

function refreshPhoneSample() {
  const prefixes = parsePrefixesInput();
  const digitLength = Math.min(15, Math.max(6, Number($('var-phone-length').value) || 10));
  $('var-phone-sample').value = generateComplexUniqueNumber({
    prefixes: prefixes.length ? prefixes : ['77', '78'],
    digitLength
  });
}

function setVarModalKind(kind) {
  currentVarKind = kind;
  document.querySelectorAll('.var-kind-pill').forEach((b) => {
    b.classList.toggle('active', b.dataset.kind === kind);
  });
  $('var-pane-single').classList.toggle('hidden', kind !== 'single');
  $('var-pane-list').classList.toggle('hidden', kind !== 'random_list');
  $('var-pane-phone').classList.toggle('hidden', kind !== 'random_phone');
  if (kind === 'random_phone') refreshPhoneSample();
}

function renderVariablesList() {
  const container = $('variables-list');
  if (state.variables.length === 0) {
    container.innerHTML = `<div class="muted" style="grid-column:1/-1;text-align:center;padding:24px;">${escapeHtml(t('noVarsYet'))}</div>`;
    return;
  }

  container.innerHTML = state.variables
    .map((v) => {
      const kindBadge =
        v.kind === 'random_list'
          ? `<span class="badge badge-ai">${escapeHtml(t('varKindList'))}</span>`
          : v.kind === 'random_phone'
          ? `<span class="badge badge-cache">${escapeHtml(t('varKindPhone'))}</span>`
          : `<span class="badge badge-static">${escapeHtml(t('pillStatic'))}</span>`;

      let bodyPreview = escapeHtml(v.value || '—');
      if (v.kind === 'random_list') {
        const items = v.items || [];
        const shown = items.slice(0, 3).map(escapeHtml).join(' • ');
        bodyPreview = `${shown}${items.length > 3 ? ` (+${items.length - 3})` : ''}` || '—';
      } else if (v.kind === 'random_phone') {
        const prefs = (v.prefixes && v.prefixes.length ? v.prefixes : ['77', '78']).join('/');
        bodyPreview = escapeHtml(t('varKindPhonePreview', { digits: v.digitLength || 10, prefixes: prefs }));
      }

      return `
        <div class="var-card" data-vid="${escapeHtml(v.id)}">
          <div class="var-card-head">
            <span class="var-card-title">${escapeHtml(v.label)}</span>
            ${kindBadge}
          </div>
          <div class="var-card-val">${bodyPreview}</div>
          <div class="row-actions">
            <button class="btn btn-outline btn-sm btn-edit-var">${escapeHtml(t('edit'))}</button>
            <button class="btn btn-danger-outline btn-sm btn-del-var">${escapeHtml(t('delete'))}</button>
          </div>
        </div>`;
    })
    .join('');

  container.querySelectorAll('.var-card').forEach((card) => {
    const vid = card.dataset.vid;
    const item = state.variables.find((v) => v.id === vid);
    card.querySelector('.btn-edit-var').addEventListener('click', () => openVarModal(item));
    card.querySelector('.btn-del-var').addEventListener('click', async () => {
      if (!confirm(t('deleteFieldConfirm', { name: item.label }))) return;
      await deleteVariable(vid);
      await reloadData();
      showToast(t('deletedToast'), 'success');
    });
  });
}

function openVarModal(variable) {
  $('var-modal-title').textContent = variable ? variable.label : t('newVarBtn');
  $('var-id').value = variable?.id || '';
  $('var-label').value = variable?.label || '';
  $('var-category').value = variable?.category || 'عام';
  $('var-value').value = variable?.value || '';
  $('var-list-items').value = Array.isArray(variable?.items) ? variable.items.join('\n') : '';
  $('var-phone-prefixes').value =
    Array.isArray(variable?.prefixes) && variable.prefixes.length
      ? variable.prefixes.join(', ')
      : '77, 78';
  $('var-phone-length').value = variable?.digitLength || 10;

  setVarModalKind(variable?.kind || 'single');
  $('var-modal').classList.remove('hidden');
}

function closeVarModal() {
  $('var-modal').classList.add('hidden');
}

async function saveVarFromModal() {
  const label = $('var-label').value.trim();
  const category = $('var-category').value.trim() || 'عام';
  if (!label) {
    showToast(t('varNameLabel'), 'error');
    return;
  }

  const payload = { id: $('var-id').value || undefined, label, category, kind: currentVarKind };
  if (currentVarKind === 'single') {
    payload.value = $('var-value').value.trim();
  } else if (currentVarKind === 'random_list') {
    const items = $('var-list-items').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (items.length === 0) return;
    payload.items = items;
  } else if (currentVarKind === 'random_phone') {
    const prefixes = parsePrefixesInput();
    payload.prefixes = prefixes.length ? prefixes : ['77', '78'];
    payload.digitLength = Math.min(15, Math.max(6, Number($('var-phone-length').value) || 10));
  }

  await upsertVariable(payload);
  closeVarModal();
  await reloadData();
  showToast(t('savedToast'), 'success');
}

/* =========================================================================
 * Tab 3: Google Gemini AI (Hidden API Key + Auto Model Discovery)
 * ========================================================================= */

function bindAiEvents() {
  $('btn-clear-api-key').addEventListener('click', async () => {
    if (!confirm(t('deleteKeyConfirm'))) return;
    await saveSettings({ geminiApiKey: '', discoveredModels: [] });
    $('ai-api-key').value = '';
    lastDiscoveredKey = '';
    await reloadData();
    showToast(t('keyDeleted'), 'success');
  });

  $('ai-api-key').addEventListener('input', () => {
    const key = $('ai-api-key').value.trim();
    clearTimeout(discoverDebounceTimer);
    if (key.length >= 25 && key !== lastDiscoveredKey) {
      discoverDebounceTimer = setTimeout(() => {
        discoverModelsFromApi(key, { autoSelectRecommended: true });
      }, 650);
    }
  });

  $('btn-discover-models').addEventListener('click', () => {
    const typedKey = $('ai-api-key').value.trim();
    const effectiveKey = typedKey || (state.settings.geminiApiKey || '').trim();
    discoverModelsFromApi(effectiveKey, { autoSelectRecommended: false });
  });

  $('ai-model').addEventListener('change', () => {
    $('custom-model-group').classList.toggle('hidden', $('ai-model').value !== 'custom');
  });

  $('btn-save-ai').addEventListener('click', async () => {
    const typedKey = $('ai-api-key').value.trim();
    const nextKey = typedKey || (state.settings.geminiApiKey || '').trim();
    await saveSettings({
      geminiApiKey: nextKey,
      geminiModel: $('ai-model').value,
      customModel: $('ai-custom-model').value.trim(),
      extraAiInstructions: $('ai-global-instructions').value.trim()
    });
    $('ai-api-key').value = '';
    await reloadData();
    showToast(t('savedToast'), 'success');
  });

  $('btn-test-ai').addEventListener('click', async () => {
    const apiKey = $('ai-api-key').value.trim();
    const model =
      $('ai-model').value === 'custom'
        ? $('ai-custom-model').value.trim()
        : $('ai-model').value;
    const resultEl = $('ai-test-result');

    resultEl.className = 'inline-status';
    resultEl.textContent = t('testing');

    try {
      const resp = await chrome.runtime.sendMessage({ type: 'TEST_GEMINI', apiKey, model });
      if (!resp?.ok) throw new Error(resp?.error);
      resultEl.className = 'inline-status ok';
      resultEl.textContent = t('connectedOk', { model });
    } catch (err) {
      resultEl.className = 'inline-status err';
      resultEl.textContent = err?.message || 'Error';
    }
  });
}

function populateModelSelect(modelsList, selectedModelId) {
  const list =
    Array.isArray(modelsList) && modelsList.length > 0 ? modelsList : FALLBACK_GEMINI_MODELS;

  const select = $('ai-model');
  const optionsHtml = list
    .map((m) => {
      const tag = m.recommended ? ' ★ Lite' : m.isLite ? ' (Lite)' : '';
      return `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}${tag}</option>`;
    })
    .join('');

  select.innerHTML = optionsHtml + `<option value="custom">${escapeHtml(t('customModelOpt'))}</option>`;

  if (selectedModelId && (selectedModelId === 'custom' || list.some((m) => m.id === selectedModelId))) {
    select.value = selectedModelId;
  } else {
    const recommended = list.find((m) => m.recommended) || list.find((m) => m.isLite) || list[0];
    if (recommended) select.value = recommended.id;
  }

  $('custom-model-group').classList.toggle('hidden', select.value !== 'custom');
}

async function discoverModelsFromApi(apiKey, { silent = false, autoSelectRecommended = false } = {}) {
  const statusEl = $('models-discovery-status');
  const btn = $('btn-discover-models');

  if (!apiKey) {
    if (!silent) showToast(t('apiKeyUnset'), 'error');
    return;
  }

  btn.disabled = true;
  statusEl.textContent = t('discoveringModels');

  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'LIST_GEMINI_MODELS',
      apiKey,
      persist: true
    });
    if (!resp?.ok) throw new Error(resp?.error);

    const models = resp.models || [];
    lastDiscoveredKey = apiKey;
    state.settings.discoveredModels = models;

    const currentSelected = $('ai-model').value || state.settings.geminiModel;
    const recommended = models.find((m) => m.recommended) || models.find((m) => m.isLite) || models[0];
    const nextSelected =
      autoSelectRecommended && recommended
        ? recommended.id
        : models.some((m) => m.id === currentSelected)
        ? currentSelected
        : recommended?.id || currentSelected;

    populateModelSelect(models, nextSelected);
    statusEl.textContent = t('discoveredCount', { count: models.length });

    if (autoSelectRecommended && recommended) {
      await saveSettings({ geminiApiKey: apiKey, geminiModel: nextSelected, discoveredModels: models });
    }
    if (!silent) showToast(t('discoveredCount', { count: models.length }), 'success');
  } catch (err) {
    statusEl.textContent = '';
    if (!silent) showToast(err?.message || 'Error', 'error');
  } finally {
    btn.disabled = false;
  }
}

function renderAiSettings() {
  const hasKey = Boolean(state.settings.geminiApiKey?.trim());
  $('ai-api-key').value = '';
  $('ai-api-key').placeholder = hasKey ? t('apiKeyPhSet') : t('apiKeyPhUnset');

  const statusPill = $('ai-key-status-pill');
  if (statusPill) {
    statusPill.className = hasKey ? 'badge badge-cache' : 'badge badge-muted';
    statusPill.textContent = hasKey ? t('apiKeySaved') : t('apiKeyUnset');
  }
  $('btn-clear-api-key')?.classList.toggle('hidden', !hasKey);

  $('ai-custom-model').value = state.settings.customModel || '';
  $('ai-global-instructions').value = state.settings.extraAiInstructions || '';

  const discovered = state.settings.discoveredModels || [];
  populateModelSelect(discovered, state.settings.geminiModel || 'gemini-2.5-flash-lite');
  if (discovered.length > 0) {
    $('models-discovery-status').textContent = t('discoveredCount', { count: discovered.length });
    lastDiscoveredKey = state.settings.geminiApiKey || '';
  }
}

/* =========================================================================
 * Tab 4: Subscription
 * ========================================================================= */

function bindLicenseEvents() {
  $('btn-opt-copy-device').addEventListener('click', () => {
    const val = $('lic-device-id').value.trim();
    if (val) navigator.clipboard.writeText(val).then(() => showToast(t('deviceIdCopied'), 'success'));
  });

  $('btn-opt-activate').addEventListener('click', async () => {
    const code = $('opt-license-code').value.trim();
    const msgEl = $('opt-license-msg');
    msgEl.className = 'inline-status';
    msgEl.textContent = '';

    if (!code) {
      msgEl.className = 'inline-status err';
      msgEl.textContent = t('enterLicenseErr');
      return;
    }

    const btn = $('btn-opt-activate');
    btn.disabled = true;
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'ACTIVATE_LICENSE', code });
      if (!resp?.ok) throw new Error(resp?.error);
      $('opt-license-code').value = '';
      msgEl.className = 'inline-status ok';
      msgEl.textContent = t('activatedToast', { days: resp.licenseStatus.daysLeft });
      showToast(msgEl.textContent, 'success');
      await refreshLicenseTab(false);
    } catch (err) {
      msgEl.className = 'inline-status err';
      msgEl.textContent = err?.message || t('invalidLicenseErr');
    } finally {
      btn.disabled = false;
    }
  });

  $('btn-opt-deactivate').addEventListener('click', async () => {
    if (!confirm(t('subDeactivateConfirm'))) return;
    await chrome.runtime.sendMessage({ type: 'DEACTIVATE_LICENSE' });
    showToast(t('subDeactivated'), 'success');
    await refreshLicenseTab(false);
  });
}

async function refreshLicenseTab(autoSwitchIfInactive = true) {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_LICENSE_STATUS', syncNetwork: true });
    const status = resp?.licenseStatus;
    if (!status) return;

    $('lic-device-id').value = status.deviceId || '';
    const badge = $('lic-status-badge');

    if (status.active) {
      badge.className = 'badge badge-cache';
      badge.textContent = t('subActive');
      $('lic-remaining').value = t('subDaysUnit', { days: status.daysLeft });
      $('lic-customer').value = [status.license?.customer, status.license?.id].filter(Boolean).join(' — ') || t('subActive');
      $('lic-expires').value = status.license?.expiresAt
        ? new Date(status.license.expiresAt).toISOString().slice(0, 10)
        : '';
      $('lic-details-grid').classList.remove('hidden');
      $('btn-opt-deactivate').classList.remove('hidden');
    } else {
      badge.className = 'badge badge-auto';
      badge.textContent = status.reason === 'expired' ? t('subExpired') : t('subInactive');
      $('lic-remaining').value = status.reason === 'expired' ? t('subExpired') : t('subInactive');
      $('lic-details-grid').classList.add('hidden');
      $('btn-opt-deactivate').classList.add('hidden');
      if (autoSwitchIfInactive && !window.location.hash) {
        switchTab('license');
      }
    }
  } catch {}
}

/* =========================================================================
 * Tab 5: General & Backup
 * ========================================================================= */

function bindGeneralEvents() {
  $('gen-language').addEventListener('change', async () => {
    const next = $('gen-language').value;
    await saveSettings({ language: next });
    state.settings.language = next;
    applyLanguage(next);
  });

  $('btn-save-general').addEventListener('click', async () => {
    const nextLang = $('gen-language').value;
    await saveSettings({
      language: nextLang,
      showFloatingButton: $('gen-show-floating').checked,
      highlightFilledFields: $('gen-highlight').checked,
      autoFillDelayMs: Math.max(0, Number($('gen-delay').value) || 0)
    });
    await reloadData();
    applyLanguage(nextLang);
    showToast(t('savedToast'), 'success');
  });

  $('btn-clear-all-caches').addEventListener('click', async () => {
    await clearAllPageCaches();
    await reloadData();
    showToast(t('allCacheCleared'), 'success');
  });

  $('btn-export-json').addEventListener('click', async () => {
    const data = await exportConfig({ includeApiKey: false });
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smart-form-autofill-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(t('exportedToast'), 'success');
  });

  $('import-merge-file').addEventListener('change', (e) => handleImportFile(e, true));
  $('import-replace-file').addEventListener('change', (e) => handleImportFile(e, false));
}

async function handleImportFile(e, merge) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;

  if (!merge && !confirm(t('importReplaceConfirm'))) return;

  try {
    const parsed = JSON.parse(await file.text());
    await importConfig(parsed, { merge });
    selectedPageId = null;
    await reloadData();
    showToast(t('importedToast'), 'success');
  } catch (err) {
    showToast(err?.message || 'Invalid JSON', 'error');
  }
}

function renderGeneralSettings() {
  $('gen-language').value = state.settings.language || 'ar';
  $('gen-show-floating').checked = state.settings.showFloatingButton !== false;
  $('gen-highlight').checked = state.settings.highlightFilledFields !== false;
  $('gen-delay').value = state.settings.autoFillDelayMs ?? 600;
}

function showToast(msg, type = 'info') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast ${type}`;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
