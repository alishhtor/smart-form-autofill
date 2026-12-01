/**
 * Chrome storage wrapper for Smart Form Autofill Extension.
 * Manages settings, reusable static variables, saved page configurations,
 * per-page AI extraction cache, and backup/restore.
 */

import { buildDefaultPattern, MATCH_TYPES } from './url-matcher.js';

export const STORAGE_KEYS = {
  SETTINGS: 'sfh_settings',
  PAGES: 'sfh_pages',
  VARIABLES: 'sfh_variables',
  PAGE_CACHE: 'sfh_page_cache',
  USED_NUMBERS: 'sfh_used_random_numbers',
  LAST_LIST_INDEX: 'sfh_last_list_index'
};

export const DEFAULT_SETTINGS = {
  language: 'ar',
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash-lite',
  customModel: '',
  discoveredModels: [],
  extraAiInstructions: '',
  showFloatingButton: true,
  highlightFilledFields: true,
  autoFillDelayMs: 600
};

export const FALLBACK_GEMINI_MODELS = [
  { id: 'gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash-Lite', isLite: true, recommended: true },
  { id: 'gemini-2.0-flash-lite', displayName: 'Gemini 2.0 Flash-Lite', isLite: true, recommended: true },
  { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', isLite: false, recommended: false },
  { id: 'gemini-2.0-flash', displayName: 'Gemini 2.0 Flash', isLite: false, recommended: false },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', isLite: false, recommended: false }
];

export function generateId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function getAllData() {
  const result = await chrome.storage.local.get([
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.PAGES,
    STORAGE_KEYS.VARIABLES,
    STORAGE_KEYS.PAGE_CACHE
  ]);

  return {
    settings: { ...DEFAULT_SETTINGS, ...(result[STORAGE_KEYS.SETTINGS] || {}) },
    pages: Array.isArray(result[STORAGE_KEYS.PAGES]) ? result[STORAGE_KEYS.PAGES] : [],
    variables: Array.isArray(result[STORAGE_KEYS.VARIABLES]) ? result[STORAGE_KEYS.VARIABLES] : [],
    pageCache:
      result[STORAGE_KEYS.PAGE_CACHE] && typeof result[STORAGE_KEYS.PAGE_CACHE] === 'object'
        ? result[STORAGE_KEYS.PAGE_CACHE]
        : {}
  };
}

export async function getSettings() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(result[STORAGE_KEYS.SETTINGS] || {}) };
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
  return next;
}

export async function getPages() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.PAGES);
  return Array.isArray(result[STORAGE_KEYS.PAGES]) ? result[STORAGE_KEYS.PAGES] : [];
}

export async function savePages(pages) {
  await chrome.storage.local.set({ [STORAGE_KEYS.PAGES]: pages });
  return pages;
}

export async function upsertPage(pageData) {
  const pages = await getPages();
  const now = Date.now();
  const idx = pageData.id ? pages.findIndex((p) => p.id === pageData.id) : -1;

  if (idx >= 0) {
    pages[idx] = {
      ...pages[idx],
      ...pageData,
      updatedAt: now
    };
    await savePages(pages);
    return pages[idx];
  }

  const newPage = {
    id: pageData.id || generateId('page'),
    name: pageData.name || 'صفحة جديدة',
    urlPattern: pageData.urlPattern || buildDefaultPattern(pageData.rawUrl || ''),
    matchType: pageData.matchType || MATCH_TYPES.PREFIX,
    enabled: pageData.enabled !== false,
    autoFillOnLoad: Boolean(pageData.autoFillOnLoad),
    showFloatingButton: pageData.showFloatingButton !== false,
    fields: Array.isArray(pageData.fields) ? pageData.fields : [],
    createdAt: now,
    updatedAt: now
  };

  pages.unshift(newPage);
  await savePages(pages);
  return newPage;
}

export async function deletePage(pageId) {
  const pages = await getPages();
  const filtered = pages.filter((p) => p.id !== pageId);
  await savePages(filtered);
  await clearPageCache(pageId);
  return filtered;
}

export async function upsertFieldOnPage(pageId, fieldData) {
  const pages = await getPages();
  const page = pages.find((p) => p.id === pageId);
  if (!page) throw new Error('الصفحة غير موجودة');

  if (!Array.isArray(page.fields)) page.fields = [];

  const idx = fieldData.id
    ? page.fields.findIndex((f) => f.id === fieldData.id)
    : page.fields.findIndex((f) => f.selector === fieldData.selector);

  const normalizedField = {
    id: fieldData.id || (idx >= 0 ? page.fields[idx].id : generateId('fld')),
    label: (fieldData.label || 'حقل بدون اسم').trim(),
    selector: (fieldData.selector || '').trim(),
    fallbackSelectors: Array.isArray(fieldData.fallbackSelectors) ? fieldData.fallbackSelectors : [],
    fieldType: fieldData.fieldType || 'text',
    expectedFormat: fieldData.expectedFormat ?? '',
    mode: fieldData.mode || 'static',
    staticValue: fieldData.staticValue ?? '',
    variableId: fieldData.variableId ?? '',
    aiPrompt: fieldData.aiPrompt ?? '',
    options: Array.isArray(fieldData.options) ? fieldData.options : [],
    enabled: fieldData.enabled !== false
  };

  if (idx >= 0) {
    page.fields[idx] = { ...page.fields[idx], ...normalizedField };
  } else {
    page.fields.push(normalizedField);
  }

  page.updatedAt = Date.now();
  await savePages(pages);
  return { page, field: normalizedField };
}

export async function deleteFieldFromPage(pageId, fieldId) {
  const pages = await getPages();
  const page = pages.find((p) => p.id === pageId);
  if (!page) return null;
  page.fields = (page.fields || []).filter((f) => f.id !== fieldId);
  page.updatedAt = Date.now();
  await savePages(pages);
  return page;
}

export async function getVariables() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.VARIABLES);
  return Array.isArray(result[STORAGE_KEYS.VARIABLES]) ? result[STORAGE_KEYS.VARIABLES] : [];
}

export async function saveVariables(variables) {
  await chrome.storage.local.set({ [STORAGE_KEYS.VARIABLES]: variables });
  return variables;
}

export async function upsertVariable(varData) {
  const variables = await getVariables();
  const idx = varData.id ? variables.findIndex((v) => v.id === varData.id) : -1;

  const kind = ['single', 'random_list', 'random_phone'].includes(varData.kind)
    ? varData.kind
    : 'single';

  const items = Array.isArray(varData.items)
    ? varData.items.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const prefixes = Array.isArray(varData.prefixes) && varData.prefixes.length > 0
    ? varData.prefixes.map((p) => String(p).replace(/\D/g, '')).filter(Boolean)
    : ['77', '78'];

  const digitLength = Math.min(15, Math.max(6, Number(varData.digitLength) || 10));

  const normalized = {
    id: varData.id || generateId('var'),
    label: (varData.label || '').trim() || 'قيمة جديدة',
    kind,
    value: kind === 'single' ? (varData.value ?? '') : '',
    items: kind === 'random_list' ? items : [],
    prefixes: kind === 'random_phone' ? (prefixes.length ? prefixes : ['77', '78']) : ['77', '78'],
    digitLength: kind === 'random_phone' ? digitLength : 10,
    category: (varData.category || 'عام').trim()
  };

  if (idx >= 0) {
    variables[idx] = { ...variables[idx], ...normalized };
  } else {
    variables.push(normalized);
  }

  await saveVariables(variables);
  return normalized;
}

/**
 * Formats a concise preview string for a variable regardless of its kind.
 */
export function formatVariablePreview(v) {
  if (!v) return 'غير محدد';
  if (v.kind === 'random_list') {
    const count = (v.items || []).length;
    return `قائمة عشوائية (${count} خيار)`;
  }
  if (v.kind === 'random_phone') {
    const prefs = (v.prefixes && v.prefixes.length ? v.prefixes : ['77', '78']).join('/');
    return `رقم عشوائي ${v.digitLength || 10} خانات (${prefs}...)`;
  }
  return v.value ?? '';
}

function cryptoRandomInt(maxExclusive) {
  if (maxExclusive <= 1) return 0;
  const arr = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  let n;
  do {
    globalThis.crypto.getRandomValues(arr);
    n = arr[0];
  } while (n >= limit);
  return n % maxExclusive;
}

/**
 * Validates that a generated numeric suffix is complex (not repetitive or sequential).
 */
function isComplexNumericSuffix(suffix) {
  if (!suffix) return false;
  // Reject 3+ identical consecutive digits (e.g. 000, 555)
  if (/(\d)\1\1/.test(suffix)) return false;

  // Reject 4+ sequential ascending or descending digits (e.g. 1234, 8765)
  let asc = 1;
  let desc = 1;
  for (let i = 1; i < suffix.length; i++) {
    const diff = suffix.charCodeAt(i) - suffix.charCodeAt(i - 1);
    asc = diff === 1 ? asc + 1 : 1;
    desc = diff === -1 ? desc + 1 : 1;
    if (asc >= 4 || desc >= 4) return false;
  }

  // Require at least min(5, suffix.length - 1) distinct digits
  const uniqueDigits = new Set(suffix.split('')).size;
  if (uniqueDigits < Math.min(5, Math.max(2, suffix.length - 1))) return false;

  // Reject obvious pair repetition like 12121212 or 454545
  if (/^(\d\d)\1{2,}/.test(suffix)) return false;

  return true;
}

/**
 * Generates a cryptographically strong, complex, non-repeating numeric string
 * (defaults to 10 digits starting with 77 or 78).
 */
export function generateComplexUniqueNumber({
  prefixes = ['77', '78'],
  digitLength = 10,
  usedSet = new Set()
} = {}) {
  const validPrefixes = (prefixes || ['77', '78'])
    .map((p) => String(p).replace(/\D/g, ''))
    .filter((p) => p.length > 0 && p.length < digitLength);
  const pool = validPrefixes.length > 0 ? validPrefixes : ['77', '78'];

  for (let attempt = 0; attempt < 250; attempt++) {
    const prefix = pool[cryptoRandomInt(pool.length)];
    const remLen = Math.max(1, digitLength - prefix.length);
    let suffix = '';
    for (let i = 0; i < remLen; i++) {
      suffix += String(cryptoRandomInt(10));
    }
    const candidate = prefix + suffix;
    if (usedSet.has(candidate)) continue;
    if (attempt < 200 && !isComplexNumericSuffix(suffix)) continue;
    return candidate;
  }

  // Guaranteed fallback if somehow exhausted
  const prefix = pool[cryptoRandomInt(pool.length)];
  const remLen = Math.max(1, digitLength - prefix.length);
  let suffix = '';
  for (let i = 0; i < remLen; i++) suffix += String(cryptoRandomInt(10));
  return prefix + suffix;
}

/**
 * Picks a random item from a list, avoiding immediate repetition when 2+ items exist.
 */
export function pickRandomListItem(items, lastIndex = -1) {
  if (!Array.isArray(items) || items.length === 0) return { value: '', index: -1 };
  if (items.length === 1) return { value: items[0], index: 0 };

  let idx = cryptoRandomInt(items.length);
  if (idx === lastIndex) {
    idx = (idx + 1 + cryptoRandomInt(items.length - 1)) % items.length;
  }
  return { value: items[idx], index: idx };
}

export async function deleteVariable(varId) {
  const variables = await getVariables();
  const next = variables.filter((v) => v.id !== varId);
  await saveVariables(next);
  return next;
}

/* =========================================================================
 * Per-Page Temporary AI Cache
 * ========================================================================= */

export async function getPageCacheMap() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.PAGE_CACHE);
  return result[STORAGE_KEYS.PAGE_CACHE] && typeof result[STORAGE_KEYS.PAGE_CACHE] === 'object'
    ? result[STORAGE_KEYS.PAGE_CACHE]
    : {};
}

export async function getPageCache(pageId) {
  if (!pageId) return null;
  const map = await getPageCacheMap();
  return map[pageId] || null;
}

export async function setPageCache(pageId, entry) {
  if (!pageId) return null;
  const map = await getPageCacheMap();
  map[pageId] = {
    aiValues: entry.aiValues || {},
    sourceNames: Array.isArray(entry.sourceNames) ? entry.sourceNames : [],
    extractedCount: Object.values(entry.aiValues || {}).filter((v) => String(v || '').trim() !== '').length,
    updatedAt: Date.now()
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.PAGE_CACHE]: map });
  return map[pageId];
}

export async function clearPageCache(pageId) {
  const map = await getPageCacheMap();
  if (pageId) {
    delete map[pageId];
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.PAGE_CACHE]: map });
  return map;
}

export async function clearAllPageCaches() {
  await chrome.storage.local.set({ [STORAGE_KEYS.PAGE_CACHE]: {} });
}

/**
 * Expands dynamic date tokens like {today}, {tomorrow}, {yesterday}, اليوم, غداً into YYYY-MM-DD
 * (content script will automatically reformat to dd-mm-yyyy or dd/mm/yyyy as needed by each input).
 */
export function expandDynamicTokens(rawValue) {
  if (rawValue === null || rawValue === undefined) return '';
  const trimmed = String(rawValue).trim();
  const lower = trimmed.toLowerCase();

  let offsetDays = null;
  if (lower === '{today}' || lower === 'اليوم' || lower === 'تاريخ اليوم') offsetDays = 0;
  else if (lower === '{tomorrow}' || lower === 'غدا' || lower === 'غداً' || lower === 'تاريخ الغد') offsetDays = 1;
  else if (lower === '{yesterday}' || lower === 'امس' || lower === 'أمس') offsetDays = -1;
  else {
    const relMatch = lower.match(/^\{today\s*([+-])\s*(\d+)\}$/);
    if (relMatch) {
      offsetDays = (relMatch[1] === '+' ? 1 : -1) * parseInt(relMatch[2], 10);
    }
  }

  if (offsetDays === null) return trimmed;
  const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Synchronous resolver for static & single-value variables (with on-the-fly fallback for dynamic variables).
 */
export function resolveStaticValues(page, variables) {
  const varMap = new Map((variables || []).map((v) => [v.id, v]));
  const values = {};

  for (const field of page?.fields || []) {
    if (field.enabled === false) continue;
    if (field.mode === 'static') {
      values[field.id] = expandDynamicTokens(field.staticValue ?? '');
    } else if (field.mode === 'variable') {
      const v = varMap.get(field.variableId);
      if (!v) {
        values[field.id] = '';
      } else if (v.kind === 'random_list') {
        values[field.id] = expandDynamicTokens(pickRandomListItem(v.items || []).value);
      } else if (v.kind === 'random_phone') {
        values[field.id] = generateComplexUniqueNumber({
          prefixes: v.prefixes,
          digitLength: v.digitLength
        });
      } else {
        values[field.id] = expandDynamicTokens(v.value ?? '');
      }
    }
  }
  return values;
}

/**
 * Async resolver that persists generated random numbers (guaranteeing non-repetition)
 * and tracks last list index (avoiding consecutive duplicates).
 */
export async function resolveStaticValuesAsync(page, variables) {
  const varMap = new Map((variables || []).map((v) => [v.id, v]));
  const values = {};

  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.USED_NUMBERS,
    STORAGE_KEYS.LAST_LIST_INDEX
  ]);

  const usedMap =
    stored[STORAGE_KEYS.USED_NUMBERS] && typeof stored[STORAGE_KEYS.USED_NUMBERS] === 'object'
      ? stored[STORAGE_KEYS.USED_NUMBERS]
      : {};
  const lastIdxMap =
    stored[STORAGE_KEYS.LAST_LIST_INDEX] && typeof stored[STORAGE_KEYS.LAST_LIST_INDEX] === 'object'
      ? stored[STORAGE_KEYS.LAST_LIST_INDEX]
      : {};

  let usedChanged = false;
  let lastIdxChanged = false;

  for (const field of page?.fields || []) {
    if (field.enabled === false) continue;

    if (field.mode === 'static') {
      values[field.id] = expandDynamicTokens(field.staticValue ?? '');
    } else if (field.mode === 'variable') {
      const v = varMap.get(field.variableId);
      if (!v) {
        values[field.id] = '';
        continue;
      }

      if (v.kind === 'random_list') {
        const prevIdx = typeof lastIdxMap[v.id] === 'number' ? lastIdxMap[v.id] : -1;
        const picked = pickRandomListItem(v.items || [], prevIdx);
        values[field.id] = expandDynamicTokens(picked.value);
        lastIdxMap[v.id] = picked.index;
        lastIdxChanged = true;
      } else if (v.kind === 'random_phone') {
        const list = Array.isArray(usedMap[v.id]) ? usedMap[v.id] : [];
        const usedSet = new Set(list);
        const generated = generateComplexUniqueNumber({
          prefixes: v.prefixes,
          digitLength: v.digitLength,
          usedSet
        });
        values[field.id] = generated;
        list.push(generated);
        // Keep up to 5000 unique historical numbers per variable
        usedMap[v.id] = list.length > 5000 ? list.slice(-5000) : list;
        usedChanged = true;
      } else {
        values[field.id] = expandDynamicTokens(v.value ?? '');
      }
    }
  }

  const toSave = {};
  if (usedChanged) toSave[STORAGE_KEYS.USED_NUMBERS] = usedMap;
  if (lastIdxChanged) toSave[STORAGE_KEYS.LAST_LIST_INDEX] = lastIdxMap;
  if (Object.keys(toSave).length > 0) {
    await chrome.storage.local.set(toSave);
  }

  return values;
}

/**
 * Exports all configuration (optionally excluding API key for safety).
 */
export async function exportConfig({ includeApiKey = false } = {}) {
  const data = await getAllData();
  const settingsCopy = { ...data.settings };
  if (!includeApiKey) {
    settingsCopy.geminiApiKey = '';
  }
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: settingsCopy,
    variables: data.variables,
    pages: data.pages
  };
}

/**
 * Imports configuration JSON with validation.
 */
export async function importConfig(payload, { merge = false } = {}) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('ملف النسخ الاحتياطي غير صالح.');
  }

  const current = await getAllData();

  const incomingSettings = payload.settings && typeof payload.settings === 'object' ? payload.settings : {};
  const nextSettings = {
    ...DEFAULT_SETTINGS,
    ...current.settings,
    ...incomingSettings,
    geminiApiKey: incomingSettings.geminiApiKey || current.settings.geminiApiKey
  };

  const incomingVars = Array.isArray(payload.variables) ? payload.variables : [];
  const incomingPages = Array.isArray(payload.pages) ? payload.pages : [];

  let nextVars = incomingVars;
  let nextPages = incomingPages;

  if (merge) {
    const varMap = new Map(current.variables.map((v) => [v.id, v]));
    for (const v of incomingVars) {
      varMap.set(v.id || generateId('var'), v);
    }
    nextVars = Array.from(varMap.values());

    const pageMap = new Map(current.pages.map((p) => [p.id, p]));
    for (const p of incomingPages) {
      pageMap.set(p.id || generateId('page'), p);
    }
    nextPages = Array.from(pageMap.values());
  }

  await chrome.storage.local.set({
    [STORAGE_KEYS.SETTINGS]: nextSettings,
    [STORAGE_KEYS.VARIABLES]: nextVars,
    [STORAGE_KEYS.PAGES]: nextPages
  });

  return { settings: nextSettings, variables: nextVars, pages: nextPages };
}
