/**
 * Background Service Worker (Manifest V3)
 * Coordinates Gemini API extraction, auto model discovery, per-page AI cache,
 * MAIN-world plugin synchronization (Select2 v3/v4, Chosen, Bootstrap-Select, jQuery UI Datepicker),
 * and content-script messaging.
 */

import {
  getAllData,
  getPages,
  saveSettings,
  upsertPage,
  upsertFieldOnPage,
  resolveStaticValuesAsync,
  getPageCache,
  setPageCache,
  clearPageCache,
  clearAllPageCaches
} from '../shared/storage.js';
import { findMatchingPages, buildDefaultPattern, MATCH_TYPES } from '../shared/url-matcher.js';
import {
  extractFieldsWithGemini,
  testGeminiConnection,
  listAvailableGeminiModels,
  resolveModelName
} from '../shared/gemini.js';
import {
  getLicenseStatus,
  activateWithCode,
  deactivateLicense
} from '../shared/license.js';

async function requireActiveLicense() {
  const status = await getLicenseStatus();
  if (!status.active) {
    throw new Error(
      status.error || 'الإضافة غير مفعّلة أو انتهت مدة الاشتراك. يرجى إدخال كود تفعيل صالح.'
    );
  }
  return status;
}

async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/content.js']
      });
      return await chrome.tabs.sendMessage(tabId, message);
    } catch {
      throw new Error('تعذر الاتصال بهذه الصفحة. أعد تحميلها ثم حاول مجدداً.');
    }
  }
}

async function syncFilledItemsInMainWorld(tabId, filledItems) {
  if (!tabId || !Array.isArray(filledItems) || filledItems.length === 0) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [filledItems],
      func: async (items) => {
        const $ = window.jQuery || window.$;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

        const findReactFiber = (domEl) => {
          const key = Object.keys(domEl).find(
            (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
          );
          return key ? domEl[key] : null;
        };

        const findReactProps = (domEl) => {
          const key = Object.keys(domEl).find((k) => k.startsWith('__reactProps$'));
          return key ? domEl[key] : null;
        };

        const invokeAncestorCallback = (domEl, propNames, payloadBuilder) => {
          let fiber = findReactFiber(domEl);
          for (let depth = 0; fiber && depth < 14; depth++) {
            // Skip native HTML host fibers ('input', 'span', 'div') — only invoke React component props (InputNumber, Calendar, etc.)
            if (typeof fiber.type !== 'string' && fiber.memoizedProps) {
              const props = fiber.memoizedProps;
              for (const fnName of propNames) {
                if (typeof props[fnName] === 'function') {
                  try {
                    props[fnName](payloadBuilder(props));
                    return true;
                  } catch {}
                }
              }
            }
            fiber = fiber.return;
          }
          return false;
        };

        for (const item of items) {
          const selectors = [item.selector, ...(item.fallbackSelectors || [])].filter(Boolean);
          let el = null;
          for (const sel of selectors) {
            try {
              const matches = Array.from(document.querySelectorAll(sel));
              for (const found of matches) {
                const candidate =
                  found.tagName.toLowerCase() === 'span' &&
                  (found.classList.contains('p-inputnumber') || found.classList.contains('p-calendar'))
                    ? found.querySelector('input') || found
                    : found;
                if (candidate && !candidate.disabled) {
                  el = candidate;
                  break;
                }
              }
              if (el) break;
            } catch {}
          }
          if (!el) continue;

          try {
            const tag = el.tagName.toLowerCase();

            // 1. PrimeReact InputNumber (e.g. transfer.amount) — drives PrimeReact's real paste/key/onValueChange pipeline!
            if (item.fieldType === 'primereact-inputnumber' && tag === 'input') {
              const cleanStr = String(item.appliedValue || item.rawValue || '')
                .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
                .replace(/[,،\s]/g, '')
                .replace(/[^\d.-]/g, '');
              const numVal = Number(cleanStr);
              if (!cleanStr || Number.isNaN(numVal)) continue;

              el.focus();
              el.select?.();
              await sleep(25);

              // Method A: Real ClipboardEvent('paste') — PrimeReact InputNumber's onPaste natively parses & calls onValueChange + onChange!
              let handledByPaste = false;
              try {
                const dt = new DataTransfer();
                dt.setData('text/plain', cleanStr);
                dt.setData('Text', cleanStr);
                const pasteEvt = new ClipboardEvent('paste', {
                  bubbles: true,
                  cancelable: true,
                  clipboardData: dt
                });
                el.dispatchEvent(pasteEvt);
                handledByPaste = pasteEvt.defaultPrevented;
              } catch {}

              await sleep(45);

              // Method B: If paste wasn't intercepted, simulate real character-by-character typing (keydown + keypress + input + keyup)
              const curDigitsAfterPaste = String(el.value || '').replace(/[,،\s]/g, '');
              if (!handledByPaste || !curDigitsAfterPaste.startsWith(cleanStr)) {
                const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
                // Clear existing value first
                if (el._valueTracker) el._valueTracker.setValue('__sfh_clear__');
                if (desc?.set) desc.set.call(el, '');
                else el.value = '';
                el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));

                let built = '';
                for (const ch of cleanStr) {
                  const code = ch.charCodeAt(0);
                  el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: ch, keyCode: code, which: code }));
                  const kp = new KeyboardEvent('keypress', { bubbles: true, cancelable: true, key: ch, charCode: code, keyCode: code, which: code });
                  el.dispatchEvent(kp);
                  built += ch;
                  if (!kp.defaultPrevented) {
                    if (el._valueTracker) el._valueTracker.setValue(built.slice(0, -1));
                    if (desc?.set) desc.set.call(el, built);
                    else el.value = built;
                    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: ch, inputType: 'insertText' }));
                  }
                  el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ch, keyCode: code, which: code }));
                }
                await sleep(40);
              }

              // Method C: Directly verify & invoke PrimeReact InputNumber's React Fiber onValueChange / onChange if still uncommitted
              const reactProps = findReactProps(el);
              if (reactProps && typeof reactProps.onBlur === 'function') {
                // Ensure blur runs through React cleanly
              }
              invokeAncestorCallback(
                el,
                ['onValueChange', 'onChange'],
                () => ({
                  originalEvent: new Event('change', { bubbles: true }),
                  value: numVal,
                  target: { name: el.name, id: el.id, value: numVal }
                })
              );

              await sleep(40);
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.blur();
              el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
              continue;
            }

            // 2. PrimeReact Calendar: verify input value was committed by popup; if empty or wrong month/year,
            // directly invoke the actual PrimeReact <Calendar> React component's onChange(Date) (skipping <InputText>!).
            if (
              (item.fieldType === 'primereact-calendar' || item.fieldType === 'primereact-calendar-fallback') &&
              item.dateParts
            ) {
              const { year, month, day } = item.dateParts;
              const dd = String(day).padStart(2, '0');
              const mm = String(month).padStart(2, '0');
              const yyyy = String(year);
              const curVal = String(el.value || '').trim();
              const alreadyMatches =
                curVal.includes(`${dd}-${mm}-${yyyy}`) ||
                curVal.includes(`${dd}/${mm}/${yyyy}`) ||
                curVal.includes(`${yyyy}-${mm}-${dd}`);

              if (!alreadyMatches) {
                const dateObj = new Date(year, month - 1, day);
                // Walk React Fiber starting from the .p-calendar wrapper (above <InputText>!) to reach <Calendar>
                const calWrapper = el.closest('.p-calendar') || el;
                let fiber = findReactFiber(calWrapper);
                let committed = false;

                for (let depth = 0; fiber && depth < 14; depth++) {
                  if (typeof fiber.type !== 'string' && fiber.memoizedProps) {
                    const props = fiber.memoizedProps;
                    const looksLikeCalendar =
                      'dateFormat' in props ||
                      'showIcon' in props ||
                      'monthNavigator' in props ||
                      'yearNavigator' in props ||
                      'viewDate' in props ||
                      'selectionMode' in props ||
                      'showButtonBar' in props ||
                      'minDate' in props ||
                      'maxDate' in props ||
                      'hideOnDateTimeSelect' in props ||
                      fiber.type?.displayName === 'Calendar' ||
                      fiber.type?.render?.displayName === 'Calendar';

                    if (looksLikeCalendar && typeof props.onChange === 'function') {
                      try {
                        props.onChange({
                          originalEvent: new Event('change', { bubbles: true }),
                          value: dateObj,
                          target: { name: el.name || '', id: el.id || '', value: dateObj },
                          stopPropagation: () => {},
                          preventDefault: () => {}
                        });
                        committed = true;
                        break;
                      } catch {}
                    }
                  }
                  fiber = fiber.return;
                }

                // Secondary fallback: type formatted string directly into <input> via MAIN-world React _valueTracker
                await sleep(50);
                if (!committed || !String(el.value || '').trim()) {
                  const formatted = item.appliedValue || `${dd}-${mm}-${yyyy}`;
                  const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
                  el.focus();
                  if (el._valueTracker) el._valueTracker.setValue('');
                  if (desc?.set) desc.set.call(el, formatted);
                  else el.value = formatted;
                  el.dispatchEvent(new InputEvent('input', { bubbles: true, data: formatted, inputType: 'insertText' }));
                  el.dispatchEvent(new Event('change', { bubbles: true }));
                  el.blur();
                }
              }
              continue;
            }

            // 3. Standard React inputs / textareas: ensure MAIN-world _valueTracker triggers React onChange if needed
            if ((tag === 'input' || tag === 'textarea') && !($ && typeof $ === 'function')) {
              const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
              const desc = Object.getOwnPropertyDescriptor(proto, 'value');
              if (el._valueTracker) {
                el._valueTracker.setValue('');
                if (desc?.set) desc.set.call(el, item.appliedValue);
                el.dispatchEvent(new InputEvent('input', { bubbles: true, data: item.appliedValue, inputType: 'insertText' }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }

            if ($ && typeof $ === 'function') {
              const $el = $(el);

              if (tag === 'select') {
                const targetVal = item.appliedValue;
                if ($el.data('select2')) {
                  if (typeof $el.select2 === 'function') {
                    const isV3 =
                      Boolean(el.id && document.getElementById('s2id_' + el.id)) ||
                      $el.prev('.select2-container').length > 0;
                    if (isV3) {
                      try {
                        $el.select2('val', targetVal, true);
                      } catch {
                        $el.val(targetVal).trigger('change');
                      }
                    } else {
                      $el.val(targetVal).trigger('change').trigger('change.select2');
                    }
                  } else {
                    $el.val(targetVal).trigger('change');
                  }
                } else if ($el.next('.chosen-container').length > 0) {
                  $el.val(targetVal).trigger('chosen:updated').trigger('change');
                } else if (
                  typeof $el.selectpicker === 'function' &&
                  ($el.hasClass('selectpicker') || $el.closest('.bootstrap-select').length > 0)
                ) {
                  $el.selectpicker('val', targetVal);
                  $el.trigger('change');
                } else {
                  $el.val(targetVal).trigger('change');
                }
              } else {
                if (el.classList.contains('hasDatepicker') && typeof $el.datepicker === 'function') {
                  try {
                    $el.val(item.appliedValue);
                    $el.datepicker('setDate', item.appliedValue);
                  } catch {
                    $el.val(item.appliedValue);
                  }
                }
                $el.trigger('input').trigger('change').trigger('blur');
              }
            } else if (typeof el.onchange === 'function') {
              el.onchange(new Event('change', { bubbles: true }));
            }
          } catch {}
        }
      }
    });
  } catch {}
}

async function updateTabBadge(tabId, url) {
  if (!tabId || !url || url.startsWith('chrome://') || url.startsWith('edge://') || url.startsWith('about:')) {
    try {
      await chrome.action.setBadgeText({ tabId, text: '' });
    } catch {}
    return;
  }

  try {
    const lic = await getLicenseStatus();
    if (!lic.active) {
      await chrome.action.setBadgeText({ tabId, text: '!' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#dc2626' });
      return;
    }

    const pages = await getPages();
    const matched = findMatchingPages(pages, url);
    if (matched.length > 0) {
      const totalFields = matched[0].fields?.filter((f) => f.enabled !== false).length || 0;
      await chrome.action.setBadgeText({ tabId, text: totalFields > 0 ? String(totalFields) : '✓' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' });
    } else {
      await chrome.action.setBadgeText({ tabId, text: '' });
    }
  } catch {}
}

async function refreshActiveTabBadge() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs[0]) {
      await updateTabBadge(tabs[0].id, tabs[0].url);
    }
  } catch {}
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    updateTabBadge(tabId, changeInfo.url || tab.url);
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    updateTabBadge(tabId, tab.url);
  } catch {}
});

chrome.storage.onChanged.addListener(() => {
  refreshActiveTabBadge();
});

// Open Quick Start Guide automatically on first installation
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err?.message || 'حدث خطأ غير متوقع.'
      });
    });
  return true;
});

async function executeFillAndSync(tabId, page, values, highlight) {
  const fillResult = await sendToTab(tabId, {
    type: 'FILL_FIELDS',
    page,
    values,
    highlight
  });

  if (fillResult?.filledItems?.length > 0) {
    await syncFilledItemsInMainWorld(tabId, fillResult.filledItems);
  }

  return fillResult;
}

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'GET_LICENSE_STATUS': {
      const licenseStatus = await getLicenseStatus({ syncNetwork: Boolean(message.syncNetwork) });
      return { licenseStatus };
    }

    case 'ACTIVATE_LICENSE': {
      const licenseStatus = await activateWithCode(message.code);
      await refreshActiveTabBadge();
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tabs[0]?.id) {
          chrome.tabs.sendMessage(tabs[0].id, { type: 'REFRESH_WIDGET' }).catch(() => {});
        }
      } catch {}
      return { licenseStatus };
    }

    case 'DEACTIVATE_LICENSE': {
      const licenseStatus = await deactivateLicense();
      await refreshActiveTabBadge();
      return { licenseStatus };
    }

    case 'GET_PAGE_CONTEXT': {
      const url = message.url || sender?.tab?.url || '';
      const licenseStatus = await getLicenseStatus();
      if (!licenseStatus.active) {
        return {
          url,
          licensed: false,
          licenseStatus,
          matchedPages: [],
          matchedPagesAll: [],
          resolvedByPage: {},
          cacheByPage: {},
          variables: [],
          settings: {}
        };
      }

      const data = await getAllData();
      const matchedPages = findMatchingPages(data.pages, url, { includeDisabled: false });
      const matchedPagesAll = findMatchingPages(data.pages, url, { includeDisabled: true });
      const resolvedByPage = {};
      const cacheByPage = {};
      for (const page of matchedPagesAll) {
        resolvedByPage[page.id] = await resolveStaticValuesAsync(page, data.variables);
        if (data.pageCache[page.id]) {
          cacheByPage[page.id] = data.pageCache[page.id];
        }
      }
      return {
        url,
        licensed: true,
        licenseStatus,
        matchedPages,
        matchedPagesAll,
        resolvedByPage,
        cacheByPage,
        variables: data.variables,
        settings: data.settings
      };
    }

    case 'SYNC_MAIN_WORLD': {
      const tabId = message.tabId || sender?.tab?.id;
      if (tabId && Array.isArray(message.filledItems)) {
        await syncFilledItemsInMainWorld(tabId, message.filledItems);
      }
      return { synced: true };
    }

    case 'SAVE_PICKED_FIELD': {
      await requireActiveLicense();
      const { pageId, pageName, pageUrl, matchType, field } = message;
      let targetPageId = pageId;

      if (!targetPageId) {
        const created = await upsertPage({
          name: pageName || 'صفحة جديدة',
          urlPattern: buildDefaultPattern(pageUrl || sender?.tab?.url || ''),
          matchType: matchType || MATCH_TYPES.PREFIX,
          enabled: true,
          autoFillOnLoad: false,
          showFloatingButton: true,
          fields: []
        });
        targetPageId = created.id;
      }

      const saved = await upsertFieldOnPage(targetPageId, field);
      if (sender?.tab?.id) {
        updateTabBadge(sender.tab.id, sender.tab.url);
      }
      return { page: saved.page, field: saved.field };
    }

    case 'FILL_STATIC_ONLY': {
      await requireActiveLicense();
      const tabId = message.tabId || sender?.tab?.id;
      if (!tabId) throw new Error('لم يتم العثور على التبويب النشط.');

      const data = await getAllData();
      const page = data.pages.find((p) => p.id === message.pageId);
      if (!page) throw new Error('الصفحة غير موجودة.');

      const values = await resolveStaticValuesAsync(page, data.variables);
      const fillResult = await executeFillAndSync(
        tabId,
        page,
        values,
        data.settings.highlightFilledFields !== false
      );

      return { fillResult, values };
    }

    case 'FILL_FROM_CACHE': {
      await requireActiveLicense();
      const tabId = message.tabId || sender?.tab?.id;
      if (!tabId) throw new Error('لم يتم العثور على التبويب النشط.');

      const data = await getAllData();
      const page = data.pages.find((p) => p.id === message.pageId);
      if (!page) throw new Error('الصفحة غير موجودة.');

      const cacheEntry = await getPageCache(page.id);
      if (!cacheEntry || !cacheEntry.aiValues) {
        throw new Error('لا توجد بيانات محفوظة مؤقتاً لهذه الصفحة.');
      }

      const staticValues =
        message.includeStatic !== false ? await resolveStaticValuesAsync(page, data.variables) : {};

      const mergedValues = {
        ...staticValues,
        ...cacheEntry.aiValues
      };

      const fillResult = await executeFillAndSync(
        tabId,
        page,
        mergedValues,
        data.settings.highlightFilledFields !== false
      );

      return { fillResult, fromCache: true, cacheEntry };
    }

    case 'CLEAR_PAGE_CACHE': {
      if (message.all) {
        await clearAllPageCaches();
      } else if (message.pageId) {
        await clearPageCache(message.pageId);
      }
      return { cleared: true };
    }

    case 'FILL_PAGE_UNIFIED':
    case 'FILL_WITH_AI': {
      await requireActiveLicense();
      const tabId = message.tabId || sender?.tab?.id;
      if (!tabId) throw new Error('لم يتم العثور على التبويب النشط.');

      const data = await getAllData();
      const page = data.pages.find((p) => p.id === message.pageId);
      if (!page) throw new Error('الصفحة غير موجودة.');

      const enabledFields = (page.fields || []).filter((f) => f.enabled !== false);
      const aiFields = enabledFields.filter((f) => f.mode === 'ai');
      const staticValues =
        message.includeStatic !== false ? await resolveStaticValuesAsync(page, data.variables) : {};

      const hasAiInput =
        (Array.isArray(message.files) && message.files.length > 0) ||
        Boolean(message.extraText && message.extraText.trim());

      let aiValues = {};
      let aiSkippedNoInput = false;
      let cacheEntry = null;

      if (aiFields.length > 0 && hasAiInput) {
        let liveMetaMap = {};
        try {
          const liveResp = await sendToTab(tabId, {
            type: 'GET_LIVE_FIELD_METADATA',
            fields: aiFields
          });
          liveMetaMap = liveResp?.metaByFieldId || {};
        } catch {}

        const enrichedAiFields = aiFields.map((f) => {
          const meta = liveMetaMap[f.id] || {};
          return {
            ...f,
            fieldType: meta.fieldType || f.fieldType,
            expectedFormat: meta.expectedFormat || f.expectedFormat || '',
            options:
              Array.isArray(meta.options) && meta.options.length > 0
                ? meta.options
                : f.options || []
          };
        });

        const model = resolveModelName(data.settings);
        aiValues = await extractFieldsWithGemini({
          apiKey: data.settings.geminiApiKey,
          model,
          aiFields: enrichedAiFields,
          files: message.files || [],
          extraText: message.extraText || '',
          extraGlobalInstructions: data.settings.extraAiInstructions || ''
        });

        // Save extracted AI values in per-page temporary cache
        cacheEntry = await setPageCache(page.id, {
          aiValues,
          sourceNames: (message.files || []).map((f) => f.name).filter(Boolean)
        });
      } else if (aiFields.length > 0 && !hasAiInput) {
        aiSkippedNoInput = true;
      }

      const mergedValues = {
        ...staticValues,
        ...aiValues
      };

      const hasAnyValueToFill = Object.values(mergedValues).some(
        (v) => v !== undefined && v !== null && String(v).trim() !== ''
      );

      if (!hasAnyValueToFill && aiSkippedNoInput) {
        throw new Error('ارفع صورة المستند أولاً لتعبئة حقول الذكاء الاصطناعي.');
      }

      const fillResult = await executeFillAndSync(
        tabId,
        page,
        mergedValues,
        data.settings.highlightFilledFields !== false
      );

      return { aiValues, mergedValues, fillResult, aiSkippedNoInput, cacheEntry };
    }

    case 'LIST_GEMINI_MODELS': {
      const storedSettings = (await getAllData()).settings;
      const effectiveKey = (message.apiKey || '').trim() || (storedSettings.geminiApiKey || '').trim();
      const models = await listAvailableGeminiModels(effectiveKey);
      if (message.persist !== false) {
        await saveSettings({ discoveredModels: models });
      }
      return { models };
    }

    case 'TEST_GEMINI': {
      const storedSettings = (await getAllData()).settings;
      const effectiveKey = (message.apiKey || '').trim() || (storedSettings.geminiApiKey || '').trim();
      const result = await testGeminiConnection(effectiveKey, message.model);
      return { result };
    }

    case 'START_PICKER_ON_TAB': {
      await requireActiveLicense();
      const tabId = message.tabId;
      if (!tabId) throw new Error('لم يتم العثور على التبويب النشط.');

      const data = await getAllData();
      const page = message.pageId ? data.pages.find((p) => p.id === message.pageId) : null;

      await sendToTab(tabId, {
        type: 'START_PICKER',
        pageId: page?.id || null,
        pageName: page?.name || message.defaultPageName || '',
        language: data.settings?.language || 'ar',
        variables: data.variables,
        existingSelectors: (page?.fields || []).map((f) => f.selector)
      });

      return { started: true };
    }

    case 'SCAN_TAB_FIELDS': {
      await requireActiveLicense();
      const tabId = message.tabId;
      if (!tabId) throw new Error('لم يتم العثور على التبويب النشط.');
      const res = await sendToTab(tabId, { type: 'SCAN_PAGE_FIELDS' });
      return { fields: res?.fields || [] };
    }

    case 'OPEN_OPTIONS': {
      await chrome.runtime.openOptionsPage();
      return { opened: true };
    }

    default:
      throw new Error(`نوع رسالة غير معروف: ${message.type}`);
  }
}
