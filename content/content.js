/**
 * Content Script — Smart Form Autofill Extension
 * Supports:
 * - Standard HTML inputs, selects, textareas, radios, checkboxes, contenteditable
 * - Select2 v3/v4, Chosen, Bootstrap-Select, jQuery UI Datepicker
 * - React & PrimeReact components: .p-dropdown, .p-calendar, .p-inputnumber, .p-selectbutton
 * - Hash-routed SPAs & multi-step wizards / tabbed forms
 * - Isolated Shadow DOM Element Picker & Unified Floating Quick-Fill Widget
 */

(() => {
  if (window.__SFH_CONTENT_LOADED__) return;
  window.__SFH_CONTENT_LOADED__ = true;

  const IGNORED_INPUT_TYPES = new Set([
    'hidden',
    'submit',
    'button',
    'reset',
    'image',
    'file'
  ]);

  let pickerActive = false;
  let pickerState = null;
  let pickerHost = null;
  let pickerShadow = null;
  let hoveredEl = null;
  let activeModalEl = null;

  let toastHost = null;
  let toastShadow = null;
  let toastTimer = null;

  let floatingHost = null;
  let floatingShadow = null;
  let floatingDismissedForUrl = '';
  let lastAutoFilledUrl = '';
  let autoFillObserver = null;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitForElement(selectorOrFn, timeoutMs = 800, intervalMs = 30) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found =
        typeof selectorOrFn === 'function'
          ? selectorOrFn()
          : document.querySelector(selectorOrFn);
      if (found) return found;
      await sleep(intervalMs);
    }
    return null;
  }

  /* =========================================================================
   * 1. Custom Widget Helpers (Select2 / Chosen / Bootstrap-Select / PrimeReact)
   * ========================================================================= */

  function isPrimeDropdown(el) {
    return Boolean(
      el &&
        el.nodeType === 1 &&
        el.classList?.contains('p-dropdown') &&
        !el.classList.contains('p-disabled')
    );
  }

  function isPrimeSelectButton(el) {
    return Boolean(
      el &&
        el.nodeType === 1 &&
        el.classList?.contains('p-selectbutton') &&
        !el.classList.contains('p-disabled')
    );
  }

  function isPrimeCalendarInput(el) {
    return Boolean(el && el.tagName?.toLowerCase() === 'input' && el.closest('.p-calendar'));
  }

  function isPrimeInputNumber(el) {
    return Boolean(
      el &&
        el.tagName?.toLowerCase() === 'input' &&
        (el.classList?.contains('p-inputnumber-input') || el.closest('.p-inputnumber'))
    );
  }

  function findSelectFromCustomWrapper(el) {
    if (!el || el.nodeType !== 1) return null;

    // Select2 v3 & v4 (.select2-container)
    const s2 = el.closest('.select2-container');
    if (s2) {
      if (s2.id && s2.id.startsWith('s2id_')) {
        const byId = document.getElementById(s2.id.slice(5));
        if (byId && byId.tagName.toLowerCase() === 'select') return byId;
      }
      if (s2.nextElementSibling?.tagName?.toLowerCase() === 'select') return s2.nextElementSibling;
      if (s2.previousElementSibling?.tagName?.toLowerCase() === 'select') return s2.previousElementSibling;
      const parentSelect = s2.parentElement?.querySelector('select');
      if (parentSelect) return parentSelect;
    }

    // Chosen (.chosen-container)
    const chosen = el.closest('.chosen-container');
    if (chosen) {
      if (chosen.id && chosen.id.endsWith('_chosen')) {
        const byId = document.getElementById(chosen.id.slice(0, -7));
        if (byId && byId.tagName.toLowerCase() === 'select') return byId;
      }
      if (chosen.previousElementSibling?.tagName?.toLowerCase() === 'select') return chosen.previousElementSibling;
      const parentSelect = chosen.parentElement?.querySelector('select');
      if (parentSelect) return parentSelect;
    }

    // Bootstrap-Select (.bootstrap-select)
    const bsSelect = el.closest('.bootstrap-select');
    if (bsSelect) {
      const innerSelect = bsSelect.querySelector('select');
      if (innerSelect) return innerSelect;
    }

    return null;
  }

  function getCustomDropdownWrapper(selectEl) {
    if (!selectEl || selectEl.tagName?.toLowerCase() !== 'select') return null;

    if (selectEl.id) {
      const s2v3 = document.getElementById(`s2id_${selectEl.id}`);
      if (s2v3 && s2v3.classList.contains('select2-container')) return s2v3;
    }
    if (selectEl.previousElementSibling?.classList?.contains('select2-container')) {
      return selectEl.previousElementSibling;
    }
    if (selectEl.nextElementSibling?.classList?.contains('select2-container')) {
      return selectEl.nextElementSibling;
    }
    if (selectEl.nextElementSibling?.classList?.contains('chosen-container')) {
      return selectEl.nextElementSibling;
    }
    const bsWrap = selectEl.closest('.bootstrap-select');
    if (bsWrap) return bsWrap;

    return null;
  }

  function getVisualElement(el) {
    if (!el) return null;
    if (el.tagName?.toLowerCase() === 'select') {
      const wrapper = getCustomDropdownWrapper(el);
      if (wrapper) return wrapper;
    }
    if (isPrimeCalendarInput(el)) {
      return el.closest('.p-calendar') || el;
    }
    if (isPrimeInputNumber(el)) {
      return el.closest('.p-inputnumber') || el;
    }
    return el;
  }

  /* =========================================================================
   * 2. Element Inspection, Label Detection & Selector Generation
   * ========================================================================= */

  function isInternalHelperInput(el) {
    if (!el || el.nodeType !== 1) return false;
    return (
      el.classList.contains('select2-focusser') ||
      el.classList.contains('select2-input') ||
      el.classList.contains('select2-search__field') ||
      el.classList.contains('p-dropdown-filter') ||
      Boolean(el.closest('#select2-drop, .p-dropdown-panel, .p-datepicker'))
    );
  }

  function isFillableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest('#sfh-picker-host, #sfh-floating-host, #sfh-toast-host')) return false;
    if (isInternalHelperInput(el)) return false;

    if (isPrimeDropdown(el) || isPrimeSelectButton(el)) return true;

    const tag = el.tagName.toLowerCase();
    if (tag === 'select' || tag === 'textarea') return !el.disabled;
    if (tag === 'input') {
      const type = (el.type || 'text').toLowerCase();
      if (IGNORED_INPUT_TYPES.has(type) || el.disabled) return false;
      // PrimeReact Calendar inputs sometimes use inputmode="none" or readOnly while still fillable via calendar popup
      if (el.readOnly && !isPrimeCalendarInput(el)) return false;
      return true;
    }
    if (el.isContentEditable) return true;
    return false;
  }

  function isElementVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 2 && rect.height > 2;
  }

  function isFieldVisibleOrWrapped(el) {
    if (!el) return false;
    if (el.tagName?.toLowerCase() === 'select') {
      const wrapper = getCustomDropdownWrapper(el);
      if (wrapper) {
        if (wrapper.classList.contains('select2-container-disabled')) return false;
        return isElementVisible(wrapper);
      }
    }
    return isElementVisible(getVisualElement(el));
  }

  function resolveFillableTarget(rawEl) {
    if (!rawEl || rawEl.nodeType !== 1) return null;
    if (rawEl.closest('#sfh-picker-host, #sfh-floating-host, #sfh-toast-host')) return null;

    // 1. Select2 / Chosen / Bootstrap-Select -> real <select>
    const wrappedSelect = findSelectFromCustomWrapper(rawEl);
    if (wrappedSelect) {
      if (wrappedSelect.disabled) return null;
      const wrapper = getCustomDropdownWrapper(wrappedSelect);
      if (wrapper?.classList?.contains('select2-container-disabled')) return null;
      return wrappedSelect;
    }

    // 2. PrimeReact Dropdown (.p-dropdown)
    const primeDrop = rawEl.closest('.p-dropdown');
    if (primeDrop) {
      return isPrimeDropdown(primeDrop) ? primeDrop : null;
    }

    // 3. PrimeReact SelectButton (.p-selectbutton)
    const primeSelBtn = rawEl.closest('.p-selectbutton');
    if (primeSelBtn) {
      return isPrimeSelectButton(primeSelBtn) ? primeSelBtn : null;
    }

    // 4. PrimeReact Calendar (.p-calendar, including its trigger icon button)
    const primeCal = rawEl.closest('.p-calendar');
    if (primeCal) {
      const inner = primeCal.querySelector('input');
      return inner && isFillableElement(inner) ? inner : null;
    }

    // 5. PrimeReact InputNumber (.p-inputnumber)
    const primeNum = rawEl.closest('.p-inputnumber');
    if (primeNum) {
      const inner = primeNum.querySelector('input');
      return inner && isFillableElement(inner) ? inner : null;
    }

    if (isFillableElement(rawEl)) return rawEl;

    // 6. <label> resolution (handles PrimeReact duplicated IDs too)
    const label = rawEl.closest('label');
    if (label) {
      if (label.control && isFillableElement(label.control)) return label.control;
      const forId = label.getAttribute('for');
      if (forId) {
        try {
          const matches = document.querySelectorAll(`#${CSS.escape(forId)}`);
          for (const m of matches) {
            const resolved = resolveFillableTarget(m);
            if (resolved) return resolved;
          }
        } catch {}
      }
      const nested = label.querySelector('input, select, textarea, .p-dropdown, .p-selectbutton');
      if (nested) return resolveFillableTarget(nested);
    }

    // 7. Contenteditable ancestor
    const ce = rawEl.closest('[contenteditable="true"], [contenteditable=""]');
    if (ce && isFillableElement(ce)) return ce;

    return null;
  }

  function getFieldType(el) {
    if (isPrimeDropdown(el)) return 'select';
    if (isPrimeSelectButton(el)) return 'select';
    if (isPrimeCalendarInput(el)) return 'date';
    if (isPrimeInputNumber(el)) return 'number';

    const tag = el.tagName.toLowerCase();
    if (tag === 'select') return 'select';
    if (tag === 'textarea') return 'textarea';
    if (tag === 'input') return (el.type || 'text').toLowerCase();
    if (el.isContentEditable) return 'contenteditable';
    return 'text';
  }

  function detectExpectedFormat(el) {
    if (!el) return '';
    if (isPrimeCalendarInput(el)) {
      const val = (el.value || '').trim();
      if (/^\d{2}\/\d{2}\/\d{4}$/.test(val)) return 'dd/mm/yyyy';
      if (/^\d{4}-\d{2}-\d{2}$/.test(val)) return 'yyyy-mm-dd';
      const ph = (el.getAttribute('placeholder') || '').trim();
      if (/^d{1,2}[\/\-.]m{1,2}[\/\-.]y{2,4}$/i.test(ph)) return ph;
      return 'dd-mm-yyyy';
    }

    const type = getFieldType(el);
    if (type === 'date') return 'YYYY-MM-DD';
    if (type === 'time') return 'HH:MM';

    const ph = (el.getAttribute('placeholder') || '').trim();
    if (/^d{1,2}[\/\-.]m{1,2}[\/\-.]y{2,4}$/i.test(ph)) return ph;
    if (/^y{4}[\/\-.]m{1,2}[\/\-.]d{1,2}$/i.test(ph)) return ph;
    if (
      el.classList.contains('hasDatepicker') ||
      el.classList.contains('datepicker_Date') ||
      el.classList.contains('datepicker')
    ) {
      return ph || 'dd/mm/yyyy';
    }
    return '';
  }

  function detectElementLabel(el) {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').replace(/[*:]\s*$/, '').trim();

    // 1. <label for="id"> (check both element id and PrimeReact wrapper id)
    const idsToCheck = [el.id, el.closest('.p-calendar, .p-inputnumber')?.id].filter(Boolean);
    for (const id of idsToCheck) {
      try {
        const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl && clean(lbl.textContent)) return clean(lbl.textContent);
      } catch {}
    }

    // 2. Wrapping <label>
    const parentLabel = el.closest('label');
    if (parentLabel) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll('input, select, textarea').forEach((n) => n.remove());
      const txt = clean(clone.textContent);
      if (txt) return txt;
    }

    // 3. aria-labelledby
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const texts = labelledBy
        .split(/\s+/)
        .map((id) => clean(document.getElementById(id)?.textContent))
        .filter(Boolean);
      if (texts.length) return texts.join(' ');
    }

    // 4. aria-label, title
    const ariaOrTitle = clean(el.getAttribute('aria-label')) || clean(el.getAttribute('title'));
    if (ariaOrTitle) return ariaOrTitle;

    // 5. PrimeFlex (.field.grid) / Bootstrap (.form-group, .row) label
    const formGroup = el.closest('.field, .form-group, .row, .control-group, tr');
    if (formGroup) {
      const visual = getVisualElement(el);
      const colDiv = visual?.parentElement;
      const prevCol = colDiv?.previousElementSibling;
      if (prevCol && !prevCol.querySelector('input, select, textarea, .p-dropdown')) {
        const prevText = clean(prevCol.textContent);
        if (prevText && prevText.length <= 80) return prevText;
      }

      const fgLabels = Array.from(formGroup.querySelectorAll(':scope > label, :scope > div > label'));
      if (fgLabels.length === 1) {
        const txt = clean(fgLabels[0].textContent);
        if (txt && txt.length <= 80) return txt;
      }
    }

    // 6. Previous sibling label
    const prev = el.previousElementSibling;
    if (prev && ['LABEL', 'SPAN', 'DIV', 'P', 'STRONG'].includes(prev.tagName) && !prev.classList.contains('select2-container')) {
      const txt = clean(prev.textContent);
      if (txt && txt.length <= 60) return txt;
    }

    return (
      clean(el.getAttribute('placeholder')) ||
      clean(el.getAttribute('name')) ||
      clean(el.id) ||
      `حقل ${getFieldType(el)}`
    );
  }

  function extractFieldOptionsSync(el) {
    if (isPrimeSelectButton(el)) {
      return Array.from(el.querySelectorAll('.p-button[role="button"]'))
        .map((btn) => {
          const txt = (btn.getAttribute('aria-label') || btn.textContent || '').trim();
          return { value: txt, text: txt };
        })
        .filter((o) => o.text);
    }

    const tag = el.tagName.toLowerCase();
    if (tag === 'select') {
      return Array.from(el.options)
        .filter((opt) => !opt.disabled)
        .map((opt) => ({
          value: opt.value,
          text: (opt.textContent || '').trim()
        }))
        .filter((opt) => opt.value !== '' || opt.text !== '');
    }

    if (tag === 'input' && (el.type || '').toLowerCase() === 'radio' && el.name) {
      const radios = document.querySelectorAll(
        `input[type="radio"][name="${CSS.escape(el.name)}"]`
      );
      return Array.from(radios).map((r) => ({
        value: r.value,
        text: detectElementLabel(r) || r.value
      }));
    }

    return [];
  }

  /**
   * Briefly opens a PrimeReact .p-dropdown overlay to read its live options, then closes it cleanly.
   */
  async function extractPrimeDropdownOptionsAsync(dropdownEl) {
    if (!isPrimeDropdown(dropdownEl)) return [];
    const trigger = dropdownEl.querySelector('.p-dropdown-trigger') || dropdownEl;

    // Close any currently open dropdown panel first
    const existingPanel = document.querySelector('body > .p-dropdown-panel');
    if (existingPanel) {
      document.body.click();
      await sleep(50);
    }

    trigger.click();
    const panel = await waitForElement(
      () => document.querySelector('body > .p-dropdown-panel .p-dropdown-items'),
      500,
      25
    );

    let options = [];
    if (panel) {
      options = Array.from(panel.querySelectorAll('li.p-dropdown-item[role="option"]'))
        .map((li) => {
          const text = (li.getAttribute('aria-label') || li.textContent || '').trim();
          return { value: text, text };
        })
        .filter((o) => o.text);
    }

    // Close panel cleanly without selecting anything
    if (document.querySelector('body > .p-dropdown-panel')) {
      trigger.click();
      await sleep(40);
      if (document.querySelector('body > .p-dropdown-panel')) {
        document.body.click();
        await sleep(40);
      }
    }

    return options;
  }

  async function extractFieldOptionsAsync(el) {
    if (isPrimeDropdown(el)) {
      return extractPrimeDropdownOptionsAsync(el);
    }
    return extractFieldOptionsSync(el);
  }

  function isUniqueSelector(selector) {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  }

  function looksDynamicId(id) {
    if (!id) return true;
    if (/^:r[0-9a-z]+:$/i.test(id)) return true;
    if (/^s2id_autogen\d+$/i.test(id)) return true;
    if (/^pr_id_\d+/i.test(id)) return true;
    if (/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)) return true;
    if (/\d{6,}/.test(id)) return true;
    return false;
  }

  function buildCssPath(el) {
    const parts = [];
    let cur = el;
    let depth = 0;

    while (cur && cur.nodeType === 1 && cur !== document.body && depth < 7) {
      const tag = cur.tagName.toLowerCase();

      if (cur.id && !looksDynamicId(cur.id)) {
        const tagIdSel = `${tag}#${CSS.escape(cur.id)}`;
        if (isUniqueSelector(tagIdSel)) {
          parts.unshift(tagIdSel);
          break;
        }
        const idSel = `#${CSS.escape(cur.id)}`;
        if (isUniqueSelector(idSel)) {
          parts.unshift(idSel);
          break;
        }
      }

      let part = tag;
      const parent = cur.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children).filter(
          (child) => child.tagName === cur.tagName
        );
        if (sameTagSiblings.length > 1) {
          const index = sameTagSiblings.indexOf(cur) + 1;
          part += `:nth-of-type(${index})`;
        }
      }

      parts.unshift(part);
      const candidate = parts.join(' > ');
      if (isUniqueSelector(candidate)) {
        return candidate;
      }

      cur = parent;
      depth++;
    }

    return parts.join(' > ');
  }

  function generateSelectors(el) {
    const candidates = [];
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.type || 'text').toLowerCase() : '';

    // 1. Prefer tag-qualified #id when PrimeReact duplicates ID on wrapper <span> + inner <input>
    if (el.id && !looksDynamicId(el.id)) {
      const idSel = `#${CSS.escape(el.id)}`;
      const tagIdSel = `${tag}#${CSS.escape(el.id)}`;
      if (isUniqueSelector(idSel)) {
        candidates.push(idSel);
      } else if (isUniqueSelector(tagIdSel)) {
        candidates.push(tagIdSel);
      }
    }

    // 2. Test / automation attributes (PrimeReact uses data-testid heavily)
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'data-field', 'data-name']) {
      const val = el.getAttribute(attr);
      if (val) {
        const sel = `${tag}[${attr}="${CSS.escape(val)}"]`;
        if (isUniqueSelector(sel)) candidates.push(sel);
      }
    }

    // 3. Name attribute (PrimeReact inputs use stable dotted names like transfer.amount)
    const name = el.getAttribute('name');
    if (name) {
      if (type === 'radio') {
        candidates.push(`input[type="radio"][name="${CSS.escape(name)}"]`);
      } else {
        const sel = `${tag}[name="${CSS.escape(name)}"]`;
        if (isUniqueSelector(sel)) {
          candidates.push(sel);
        } else if (type) {
          const selWithType = `${tag}[type="${CSS.escape(type)}"][name="${CSS.escape(name)}"]`;
          if (isUniqueSelector(selWithType)) candidates.push(selWithType);
        }
      }
    }

    // 4. aria-label / placeholder
    for (const attr of ['aria-label', 'placeholder']) {
      const val = el.getAttribute(attr);
      if (val && val.length <= 80 && !/^d{1,2}[\/-]m{1,2}[\/-]y{2,4}$/i.test(val)) {
        const sel = `${tag}[${attr}="${CSS.escape(val)}"]`;
        if (isUniqueSelector(sel)) candidates.push(sel);
      }
    }

    // 5. Dynamic ID fallback
    if (el.id && looksDynamicId(el.id)) {
      const tagIdSel = `${tag}#${CSS.escape(el.id)}`;
      if (isUniqueSelector(tagIdSel)) candidates.push(tagIdSel);
    }

    const cssPath = buildCssPath(el);
    if (cssPath && !candidates.includes(cssPath)) {
      candidates.push(cssPath);
    }

    const unique = Array.from(new Set(candidates)).filter(Boolean);
    return {
      selector: unique[0] || cssPath,
      fallbackSelectors: unique.slice(1)
    };
  }

  function findElementForField(field) {
    const allSelectors = [field.selector, ...(field.fallbackSelectors || [])].filter(Boolean);
    for (const sel of allSelectors) {
      try {
        const matches = Array.from(document.querySelectorAll(sel));
        for (const found of matches) {
          // If a saved selector hit a PrimeReact Calendar/InputNumber wrapper <span>, unwrap to its <input>
          if (
            found.tagName.toLowerCase() === 'span' &&
            (found.classList.contains('p-calendar') || found.classList.contains('p-inputnumber'))
          ) {
            const innerInput = found.querySelector('input');
            if (innerInput && !innerInput.disabled) return innerInput;
          }
          // Skip disabled duplicate elements (e.g., disabled transfer-currency vs active one)
          if (found.disabled || found.classList?.contains('p-disabled')) continue;

          const wrappedSelect = findSelectFromCustomWrapper(found);
          return wrappedSelect || found;
        }
      } catch {}
    }
    return null;
  }

  function suggestAiPrompt(label, fieldType, expectedFormat) {
    const l = (label || '').toLowerCase();
    if (/مطار|airport|فرع/.test(l)) {
      return 'استخرج مطار المغادرة من العراق من التذكرة واختر الفرع المطابق من القائمة';
    }
    if (/وجهة|بلد|دولة|destination|country/.test(l)) {
      return 'استخرج البلد المطلوب من المستند واختر الخيار المطابق من القائمة';
    }
    if (/غرض|غاية|purpose/.test(l)) {
      return 'استخرج الغرض من السفر من المستند واختر الخيار المطابق من القائمة';
    }
    if (/طيران|شركة الطيران|airline|carrier/.test(l)) {
      return 'استخرج اسم شركة الطيران (Airline Name) من تذكرة السفر';
    }
    if (/وقت|ساعة|time/.test(l) || fieldType === 'time') {
      return 'استخرج وقت إقلاع الرحلة بصيغة 24 ساعة HH:MM (مثال 14:30)';
    }
    if (/تاريخ السفر|تاريخ الرحلة|travel\s*date|departure/.test(l)) {
      return `استخرج تاريخ السفر / المغادرة من التذكرة${expectedFormat ? ` بصيغة ${expectedFormat}` : ''}`;
    }
    if (/جواز|passport/.test(l)) {
      if (/انتهاء|expiry|exp|valid/.test(l)) {
        return `تاريخ انتهاء صلاحية جواز السفر${expectedFormat ? ` بصيغة ${expectedFormat}` : ' بصيغة YYYY-MM-DD'}`;
      }
      if (/إصدار|اصدار|issue/.test(l)) {
        return `تاريخ إصدار جواز السفر${expectedFormat ? ` بصيغة ${expectedFormat}` : ' بصيغة YYYY-MM-DD'}`;
      }
      return 'رقم جواز السفر (Passport Number) بالأحرف والأرقام الإنجليزية بدون مسافات';
    }
    if (/تذكرة|ticket|pnr|حجز|booking/.test(l)) {
      return 'رقم التذكرة أو رمز الحجز (PNR / Booking Reference)';
    }
    if (/رحلة|flight/.test(l)) {
      return 'رقم الرحلة الجوية (Flight Number)';
    }
    if (/ميلاد|birth|dob/.test(l)) {
      return `تاريخ الميلاد${expectedFormat ? ` بصيغة ${expectedFormat}` : ' بصيغة YYYY-MM-DD'}`;
    }
    if (/جنسية|nationality/.test(l)) {
      return 'الجنسية كما هي في المستند';
    }
    if (/جنس|gender|sex/.test(l)) {
      return 'الجنس (ذكر أو أنثى / Male أو Female) بما يطابق خيارات الحقل';
    }
    if (/اسم أول|الاسم الأول|first\s*name|given/.test(l)) {
      return 'الاسم الأول كما يظهر في الجواز أو المستند';
    }
    if (/عائلة|أخير|اللقب|last\s*name|surname|family/.test(l)) {
      return 'اسم العائلة / اللقب كما يظهر في الجواز أو المستند';
    }
    if (/اسم|name/.test(l)) {
      return 'الاسم الكامل كما يظهر في المستند';
    }
    if (fieldType === 'date' || expectedFormat) {
      return `استخرج "${label}"${expectedFormat ? ` بصيغة ${expectedFormat}` : ' بصيغة YYYY-MM-DD'}`;
    }
    return `استخرج قيمة "${label}" من الصورة أو المستند المرفق بدقة`;
  }

  function scanPageFields() {
    const elements = document.querySelectorAll(
      '.p-dropdown, .p-selectbutton, select, input, textarea, [contenteditable="true"], [contenteditable=""]'
    );
    const seenRadioGroups = new Set();
    const seenSelectors = new Set();
    const results = [];

    for (const el of elements) {
      if (!isFillableElement(el) || !isFieldVisibleOrWrapped(el)) continue;

      const fieldType = getFieldType(el);
      if (fieldType === 'radio' && el.name) {
        if (seenRadioGroups.has(el.name)) continue;
        seenRadioGroups.add(el.name);
      }

      const { selector, fallbackSelectors } = generateSelectors(el);
      if (!selector || seenSelectors.has(selector)) continue;
      seenSelectors.add(selector);

      let currentValue = '';
      if (isPrimeDropdown(el)) {
        currentValue = (el.querySelector('.p-dropdown-label')?.textContent || '').trim();
      } else if (isPrimeSelectButton(el)) {
        const activeBtn = el.querySelector('.p-button[aria-pressed="true"], .p-button.p-highlight');
        currentValue = (activeBtn?.getAttribute('aria-label') || activeBtn?.textContent || '').trim();
      } else if (fieldType === 'checkbox') {
        currentValue = String(el.checked);
      } else {
        currentValue = el.value || '';
      }

      results.push({
        label: detectElementLabel(el),
        selector,
        fallbackSelectors,
        fieldType,
        expectedFormat: detectExpectedFormat(el),
        currentValue,
        options: extractFieldOptionsSync(el)
      });
    }

    return results;
  }

  /* =========================================================================
   * 3. Text, Arabic Digit, Date, Time & Option Normalization
   * ========================================================================= */

  const MONTH_MAP = {
    // English
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12,
    // Arabic (Levantine / Iraqi & Gulf / Egyptian, normalized without hamza)
    'كانون الثاني': 1, 'كانون ثاني': 1, 'يناير': 1,
    'شباط': 2, 'فبراير': 2,
    'اذار': 3, 'مارس': 3,
    'نيسان': 4, 'ابريل': 4, 'افريل': 4,
    'ايار': 5, 'مايو': 5, 'ماي': 5,
    'حزيران': 6, 'يونيو': 6, 'جوان': 6,
    'تموز': 7, 'يوليو': 7, 'جويلية': 7,
    'اب': 8, 'اغسطس': 8, 'اوت': 8,
    'ايلول': 9, 'سبتمبر': 9,
    'تشرين الاول': 10, 'تشرين اول': 10, 'اكتوبر': 10,
    'تشرين الثاني': 11, 'تشرين ثاني': 11, 'نوفمبر': 11,
    'كانون الاول': 12, 'كانون اول': 12, 'ديسمبر': 12
  };

  function toWesternDigits(str) {
    return String(str ?? '')
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  }

  function normalizeMatchText(str) {
    return toWesternDigits(str)
      .replace(/[\u200B-\u200F\u202A-\u202E\u061C\uFEFF]/g, '') // Strip Unicode BiDi/invisible marks
      .trim()
      .toLowerCase()
      .replace(/[\u064B-\u065F\u0670]/g, '')
      .replace(/[أإآ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/[-_/\\]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function expandInlineDateToken(raw) {
    const trimmed = String(raw ?? '').trim();
    const lower = trimmed.toLowerCase();
    let offsetDays = null;
    if (lower === '{today}' || lower === 'اليوم' || lower === 'تاريخ اليوم') offsetDays = 0;
    else if (lower === '{tomorrow}' || lower === 'غدا' || lower === 'غداً' || lower === 'تاريخ الغد') offsetDays = 1;
    else if (lower === '{yesterday}' || lower === 'امس' || lower === 'أمس') offsetDays = -1;
    else {
      const rel = lower.match(/^\{today\s*([+-])\s*(\d+)\}$/);
      if (rel) offsetDays = (rel[1] === '+' ? 1 : -1) * parseInt(rel[2], 10);
    }
    if (offsetDays === null) return trimmed;
    const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function parseDateParts(raw) {
    const str = toWesternDigits(expandInlineDateToken(raw)).trim();
    if (!str) return null;

    // YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD
    let m = str.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/);
    if (m) {
      return { year: m[1], month: m[2].padStart(2, '0'), day: m[3].padStart(2, '0') };
    }

    // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
    m = str.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
    if (m) {
      const a = parseInt(m[1], 10);
      const b = parseInt(m[2], 10);
      const year = m[3];
      if (b > 12 && a <= 12) {
        return { year, month: String(a).padStart(2, '0'), day: String(b).padStart(2, '0') };
      }
      return { year, month: String(b).padStart(2, '0'), day: String(a).padStart(2, '0') };
    }

    // DD MON YYYY (e.g., 15 JAN 2029)
    m = str.match(/^(\d{1,2})\s+([a-zA-Z]+)\s+(\d{4})$/);
    if (m && MONTH_MAP[m[2].toLowerCase()]) {
      return {
        year: m[3],
        month: String(MONTH_MAP[m[2].toLowerCase()]).padStart(2, '0'),
        day: m[1].padStart(2, '0')
      };
    }

    // MON DD, YYYY
    m = str.match(/^([a-zA-Z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
    if (m && MONTH_MAP[m[1].toLowerCase()]) {
      return {
        year: m[3],
        month: String(MONTH_MAP[m[1].toLowerCase()]).padStart(2, '0'),
        day: m[2].padStart(2, '0')
      };
    }

    const parsed = new Date(str);
    if (!Number.isNaN(parsed.getTime())) {
      return {
        year: String(parsed.getFullYear()),
        month: String(parsed.getMonth() + 1).padStart(2, '0'),
        day: String(parsed.getDate()).padStart(2, '0')
      };
    }

    return null;
  }

  function formatDateForInput(raw, targetFormat) {
    const parts = parseDateParts(raw);
    if (!parts) return String(raw || '').trim();
    const fmt = (targetFormat || 'YYYY-MM-DD').toLowerCase();
    if (fmt.startsWith('dd/mm/yyyy') || fmt.startsWith('d/m/yyyy')) {
      return `${parts.day}/${parts.month}/${parts.year}`;
    }
    if (fmt.startsWith('dd-mm-yyyy') || fmt.startsWith('d-m-yyyy')) {
      return `${parts.day}-${parts.month}-${parts.year}`;
    }
    if (fmt.startsWith('mm/dd/yyyy')) {
      return `${parts.month}/${parts.day}/${parts.year}`;
    }
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  function normalizeTimeValue(raw) {
    const str = toWesternDigits(raw).trim();
    if (!str) return '';

    const m = str.match(/(\d{1,2})\s*[:.]\s*(\d{2})(?:\s*[:.]\s*\d{2})?\s*(am|pm|ص|م|صباحا|مساءا|مساء)?/i);
    if (!m) return str;

    let hour = parseInt(m[1], 10);
    const minute = m[2].padStart(2, '0');
    const meridiem = (m[3] || '').toLowerCase();

    if ((meridiem === 'pm' || meridiem === 'م' || meridiem.startsWith('مساء')) && hour < 12) {
      hour += 12;
    } else if ((meridiem === 'am' || meridiem === 'ص' || meridiem.startsWith('صباح')) && hour === 12) {
      hour = 0;
    }

    if (hour < 0 || hour > 23) return str;
    return `${String(hour).padStart(2, '0')}:${minute}`;
  }

  /**
   * Generic smart matcher over any array of { item, value, text } candidates.
   */
  function findBestOptionMatch(candidates, rawVal) {
    const target = String(rawVal ?? '').trim();
    const targetNorm = normalizeMatchText(target);
    if (!targetNorm) return null;

    // 1. Exact value match
    let match = candidates.find((c) => c.value === target);
    if (match) return match.item;

    // 2. Exact text match
    match = candidates.find((c) => c.text === target);
    if (match) return match.item;

    // 3. Normalized Arabic/English match
    match = candidates.find(
      (c) =>
        normalizeMatchText(c.value) === targetNorm ||
        normalizeMatchText(c.text) === targetNorm
    );
    if (match) return match.item;

    // 4. Partial substring match
    if (targetNorm.length >= 2) {
      match = candidates.find((c) => {
        const txtNorm = normalizeMatchText(c.text);
        if (!txtNorm || txtNorm === 'اختر') return false;
        return txtNorm.includes(targetNorm) || (targetNorm.includes(txtNorm) && txtNorm.length >= 3);
      });
      if (match) return match.item;
    }

    // 5. Token overlap score
    const targetTokens = targetNorm.split(' ').filter((t) => t.length >= 2 && t !== 'مطار');
    if (targetTokens.length > 0) {
      let best = null;
      let bestScore = 0;
      for (const c of candidates) {
        const txtNorm = normalizeMatchText(c.text);
        if (!txtNorm || txtNorm === 'اختر') continue;
        let score = 0;
        for (const tok of targetTokens) {
          if (txtNorm.includes(tok)) score++;
        }
        if (score > bestScore) {
          bestScore = score;
          best = c.item;
        }
      }
      if (best && bestScore > 0) return best;
    }

    return null;
  }

  function matchSelectOption(selectEl, rawVal) {
    const candidates = Array.from(selectEl.options).map((o) => ({
      item: o,
      value: o.value,
      text: (o.textContent || '').trim()
    }));
    return findBestOptionMatch(candidates, rawVal);
  }

  function setNativeValue(el, value) {
    const prevValue = el.value;
    const tag = el.tagName.toLowerCase();
    let proto = null;
    if (tag === 'input') proto = window.HTMLInputElement.prototype;
    else if (tag === 'textarea') proto = window.HTMLTextAreaElement.prototype;
    else if (tag === 'select') proto = window.HTMLSelectElement.prototype;

    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }

    // Reset React's internal _valueTracker so React SyntheticEvent always fires onChange
    const tracker = el._valueTracker;
    if (tracker && typeof tracker.setValue === 'function') {
      tracker.setValue(prevValue === value ? '' : prevValue);
    }
  }

  function dispatchFormEvents(el) {
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }));
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function updateCustomDropdownVisualFallback(selectEl, matchedOption) {
    const wrapper = getCustomDropdownWrapper(selectEl);
    if (!wrapper) return;
    const chosenSpan = wrapper.querySelector('.select2-chosen, .select2-selection__rendered');
    if (chosenSpan) {
      chosenSpan.textContent = (matchedOption.textContent || matchedOption.value).trim();
    }
    const anchor = wrapper.querySelector('.select2-choice');
    if (anchor) anchor.classList.remove('select2-default');
  }

  function parseBooleanValue(rawVal) {
    if (typeof rawVal === 'boolean') return rawVal;
    const norm = String(rawVal ?? '').trim().toLowerCase();
    return ['true', '1', 'yes', 'y', 'on', 'checked', 'نعم', 'صح', 'مفعل'].includes(norm);
  }

  /* =========================================================================
   * 4. PrimeReact Async Fillers (.p-dropdown, .p-selectbutton, .p-calendar, .p-inputnumber)
   * ========================================================================= */

  async function fillPrimeDropdown(dropdownEl, rawVal, highlight) {
    const strVal = String(rawVal ?? '').trim();
    if (!strVal) return { status: 'skipped' };

    const trigger = dropdownEl.querySelector('.p-dropdown-trigger') || dropdownEl;

    // Close any open panel first
    if (document.querySelector('body > .p-dropdown-panel')) {
      document.body.click();
      await sleep(50);
    }

    trigger.click();
    const panel = await waitForElement(() => document.querySelector('body > .p-dropdown-panel'), 800, 30);
    if (!panel) return { status: 'error', error: 'لم تفتح القائمة المنسدلة' };

    const findMatchingLi = () => {
      const items = Array.from(panel.querySelectorAll('li.p-dropdown-item[role="option"]'));
      const candidates = items.map((li) => {
        const text = (li.getAttribute('aria-label') || li.textContent || '').trim();
        return { item: li, value: text, text };
      });
      return findBestOptionMatch(candidates, strVal);
    };

    let matchedLi = findMatchingLi();

    // If filter input exists and direct match failed, type into filter and retry
    if (!matchedLi) {
      const filterInput = panel.querySelector('input.p-dropdown-filter');
      if (filterInput) {
        filterInput.focus();
        setNativeValue(filterInput, strVal);
        filterInput.dispatchEvent(new InputEvent('input', { bubbles: true, data: strVal, inputType: 'insertText' }));
        await sleep(150);
        matchedLi = findMatchingLi();
      }
    }

    if (!matchedLi) {
      // Close panel cleanly
      if (document.querySelector('body > .p-dropdown-panel')) {
        trigger.click();
        await sleep(40);
      }
      return { status: 'option_not_found' };
    }

    matchedLi.scrollIntoView({ block: 'nearest' });
    matchedLi.click();
    await sleep(90);

    if (highlight) flashHighlight(dropdownEl);
    return {
      status: 'filled',
      el: dropdownEl,
      appliedValue: (matchedLi.getAttribute('aria-label') || matchedLi.textContent || strVal).trim(),
      fieldType: 'primereact-dropdown'
    };
  }

  function fillPrimeSelectButton(btnGroupEl, rawVal, highlight) {
    const strVal = String(rawVal ?? '').trim();
    if (!strVal) return { status: 'skipped' };

    const buttons = Array.from(btnGroupEl.querySelectorAll('.p-button[role="button"]'));
    const candidates = buttons.map((btn) => {
      const text = (btn.getAttribute('aria-label') || btn.textContent || '').trim();
      return { item: btn, value: text, text };
    });

    const matchBtn = findBestOptionMatch(candidates, strVal);
    if (!matchBtn) return { status: 'option_not_found' };

    if (matchBtn.getAttribute('aria-pressed') !== 'true' && !matchBtn.classList.contains('p-highlight')) {
      matchBtn.click();
    }
    if (highlight) flashHighlight(btnGroupEl);
    return {
      status: 'filled',
      el: btnGroupEl,
      appliedValue: (matchBtn.getAttribute('aria-label') || matchBtn.textContent || strVal).trim(),
      fieldType: 'primereact-selectbutton'
    };
  }

  function parseMonthNameToNumber(text) {
    const norm = normalizeMatchText(text);
    if (!norm) return 0;
    if (/^\d{1,2}$/.test(norm)) {
      const n = parseInt(norm, 10);
      return n >= 1 && n <= 12 ? n : 0;
    }
    if (MONTH_MAP[norm]) return MONTH_MAP[norm];
    // Sort keys longest-first so "كانون الثاني" matches before "كانون" / "اب" doesn't collide
    const keys = Object.keys(MONTH_MAP).sort((a, b) => b.length - a.length);
    for (const k of keys) {
      if (k.length >= 3 && norm.includes(k)) return MONTH_MAP[k];
    }
    return 0;
  }

  function findVisibleDatepicker(calWrap) {
    const candidates = [
      calWrap?.querySelector('.p-datepicker'),
      ...Array.from(document.querySelectorAll('.p-datepicker.p-component, body > .p-datepicker'))
    ].filter(Boolean);
    return candidates.find((el) => isElementVisible(el)) || candidates[0] || null;
  }

  async function fillPrimeCalendar(inputEl, rawVal, highlight) {
    const parts = parseDateParts(rawVal);
    const calWrap = inputEl.closest('.p-calendar') || inputEl;
    const expectedFmt = detectExpectedFormat(inputEl) || 'dd-mm-yyyy';
    const formattedText = formatDateForInput(rawVal, expectedFmt);
    const dateParts = parts
      ? {
          year: parseInt(parts.year, 10),
          month: parseInt(parts.month, 10),
          day: parseInt(parts.day, 10)
        }
      : null;

    if (dateParts) {
      const { year: targetYear, month: targetMonth, day: targetDay } = dateParts;

      // Close any previously open calendar overlay
      const stalePopup = findVisibleDatepicker(null);
      if (stalePopup) {
        document.body.click();
        await sleep(60);
      }

      const triggerBtn = calWrap.querySelector('.p-datepicker-trigger') || inputEl;
      triggerBtn.click();

      let popup = await waitForElement(() => findVisibleDatepicker(calWrap), 900, 30);
      if (popup) {
        try {
          const getCurYear = (p) => {
            if (!p || !p.isConnected) return 0;
            const yrSel = p.querySelector('select.p-datepicker-year');
            if (yrSel) return parseInt(toWesternDigits(yrSel.value), 10) || 0;
            const yrEl = p.querySelector('.p-datepicker-year');
            return yrEl ? parseInt(toWesternDigits(yrEl.textContent).replace(/\D/g, ''), 10) : 0;
          };

          const getCurMonth = (p) => {
            if (!p || !p.isConnected) return 0;
            const moSel = p.querySelector('select.p-datepicker-month');
            if (moSel) {
              const v = parseInt(toWesternDigits(moSel.value), 10);
              return Number.isNaN(v) ? 0 : v + 1;
            }
            const moEl = p.querySelector('.p-datepicker-month');
            return moEl ? parseMonthNameToNumber(moEl.textContent) : 0;
          };

          let curYear = getCurYear(popup);
          let curMonth = getCurMonth(popup);
          const initialDiff =
            curYear && curMonth ? (targetYear - curYear) * 12 + (targetMonth - curMonth) : 999;

          // Strategy A: If <select> navigators exist, set them directly
          const yearSelect = popup.querySelector('select.p-datepicker-year');
          if (yearSelect && curYear !== targetYear) {
            setNativeValue(yearSelect, String(targetYear));
            dispatchFormEvents(yearSelect);
            await sleep(120);
          }
          const monthSelect = popup.querySelector('select.p-datepicker-month');
          if (monthSelect && getCurMonth(popup) !== targetMonth) {
            setNativeValue(monthSelect, String(targetMonth - 1));
            dispatchFormEvents(monthSelect);
            await sleep(120);
          }

          // Strategy B: For dates within +/-24 months (e.g. Month 11 -> Month 12), step directly
          // with .p-datepicker-next / .p-datepicker-prev! Never clicks header month/year buttons
          // that unmount themselves and accidentally trigger PrimeReact's click-outside close!
          if (!yearSelect && !monthSelect && Math.abs(initialDiff) <= 24) {
            for (let step = 0; step < 26; step++) {
              popup = findVisibleDatepicker(calWrap);
              if (!popup) break;
              curYear = getCurYear(popup);
              curMonth = getCurMonth(popup);
              if (!curYear || !curMonth) break;
              if (curYear === targetYear && curMonth === targetMonth) break;

              const diff = (targetYear - curYear) * 12 + (targetMonth - curMonth);
              const navBtn =
                diff > 0
                  ? popup.querySelector('.p-datepicker-next')
                  : popup.querySelector('.p-datepicker-prev');
              if (!navBtn || navBtn.disabled || navBtn.classList.contains('p-disabled')) break;

              const prevM = curMonth;
              const prevY = curYear;
              navBtn.click();

              // Wait for React to re-render the new month header
              await waitForElement(() => {
                const live = findVisibleDatepicker(calWrap);
                if (!live) return true;
                return getCurMonth(live) !== prevM || getCurYear(live) !== prevY;
              }, 350, 25);
            }
          } else if (!yearSelect && !monthSelect && curYear && curYear !== targetYear) {
            // Strategy C: Far year (>24 months away) -> try YearPicker -> MonthPicker cleanly
            const yearBtn = popup.querySelector('button.p-datepicker-year');
            if (yearBtn && !yearBtn.disabled) {
              yearBtn.click();
              const yearReady = await waitForElement(
                () => findVisibleDatepicker(calWrap)?.querySelector('.p-yearpicker-year'),
                400,
                25
              );
              if (yearReady) {
                for (let step = 0; step < 20; step++) {
                  popup = findVisibleDatepicker(calWrap);
                  if (!popup) break;
                  const yearCells = Array.from(popup.querySelectorAll('.p-yearpicker-year'));
                  if (yearCells.length === 0) break;
                  const nums = yearCells.map((c) =>
                    parseInt(toWesternDigits(c.textContent).replace(/\D/g, ''), 10)
                  );
                  const exactCell = yearCells.find((_c, idx) => nums[idx] === targetYear);
                  if (exactCell) {
                    exactCell.click();
                    await sleep(100);
                    break;
                  }
                  const validNums = nums.filter(Boolean);
                  const minYr = Math.min(...validNums);
                  const maxYr = Math.max(...validNums);
                  const navBtn =
                    targetYear < minYr
                      ? popup.querySelector('.p-datepicker-prev')
                      : targetYear > maxYr
                      ? popup.querySelector('.p-datepicker-next')
                      : null;
                  if (!navBtn || navBtn.disabled) break;
                  navBtn.click();
                  await sleep(70);
                }

                const mpReady = await waitForElement(
                  () => findVisibleDatepicker(calWrap)?.querySelector('.p-monthpicker-month'),
                  400,
                  25
                );
                if (mpReady) {
                  popup = findVisibleDatepicker(calWrap);
                  const monthCells = Array.from(popup?.querySelectorAll('.p-monthpicker-month') || []);
                  if (monthCells[targetMonth - 1]) {
                    monthCells[targetMonth - 1].click();
                    await waitForElement(
                      () => findVisibleDatepicker(calWrap)?.querySelector('table.p-datepicker-calendar'),
                      450,
                      25
                    );
                  }
                }
              }
            }
          }

          // Final day click if popup is still open and on the target month/year
          popup = findVisibleDatepicker(calWrap);
          if (popup) {
            const calTable = await waitForElement(
              () => findVisibleDatepicker(calWrap)?.querySelector('table.p-datepicker-calendar'),
              350,
              25
            );
            popup = findVisibleDatepicker(calWrap);
            if (calTable && popup) {
              const finalYear = getCurYear(popup);
              const finalMonth = getCurMonth(popup);
              const onRightMonth =
                (!finalYear || finalYear === targetYear) &&
                (!finalMonth || finalMonth === targetMonth);

              if (onRightMonth) {
                const daySpans = Array.from(
                  popup.querySelectorAll(
                    'table.p-datepicker-calendar td:not(.p-datepicker-other-month) > span:not(.p-disabled)'
                  )
                );
                const targetCell = daySpans.find(
                  (sp) => parseInt(toWesternDigits(sp.textContent).trim(), 10) === targetDay
                );

                if (targetCell) {
                  targetCell.click();
                  await sleep(110);
                  if (highlight) flashHighlight(calWrap);
                  return {
                    status: 'filled',
                    el: inputEl,
                    appliedValue: inputEl.value || formattedText,
                    dateParts,
                    fieldType: 'primereact-calendar'
                  };
                }
              }
            }
          }
        } catch {}

        // Close popup cleanly if still open
        if (findVisibleDatepicker(calWrap)) {
          document.body.click();
          await sleep(60);
        }
      }
    }

    // Always pass dateParts + formattedText so MAIN-world React Calendar fiber guarantees commit!
    if (highlight) flashHighlight(calWrap);
    return {
      status: 'filled',
      el: inputEl,
      appliedValue: formattedText,
      dateParts,
      fieldType: 'primereact-calendar'
    };
  }

  async function fillPrimeInputNumber(inputEl, rawVal, highlight) {
    // Normalize Arabic digits and strip currency/commas/spaces
    const cleanNum = toWesternDigits(rawVal)
      .replace(/[,،\s]/g, '')
      .replace(/[^\d.-]/g, '');

    if (!cleanNum) return { status: 'skipped' };

    const visual = inputEl.closest('.p-inputnumber') || inputEl;
    // Do NOT pre-write with execCommand here (which bypasses PrimeReact InputNumber's onPaste/onKeyPress state);
    // Let MAIN-world React sync run PrimeReact's real paste/key/onValueChange pipeline cleanly!
    if (highlight) flashHighlight(visual);
    return {
      status: 'filled',
      el: inputEl,
      appliedValue: cleanNum,
      fieldType: 'primereact-inputnumber'
    };
  }

  /* =========================================================================
   * 5. Unified Async Field Filling Engine
   * ========================================================================= */

  async function fillSingleField(field, rawValue, highlight) {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
      return { status: 'skipped' };
    }

    const el = findElementForField(field);
    if (!el) return { status: 'missing' };

    const strVal = String(rawValue).trim();

    try {
      // PrimeReact widgets first
      if (isPrimeDropdown(el)) {
        return await fillPrimeDropdown(el, strVal, highlight);
      }
      if (isPrimeSelectButton(el)) {
        return fillPrimeSelectButton(el, strVal, highlight);
      }
      if (isPrimeCalendarInput(el)) {
        return await fillPrimeCalendar(el, strVal, highlight);
      }
      if (isPrimeInputNumber(el)) {
        return await fillPrimeInputNumber(el, strVal, highlight);
      }

      const type = getFieldType(el);
      const visualTarget = getVisualElement(el);

      if (type === 'select') {
        const matchedOption = matchSelectOption(el, strVal);
        if (!matchedOption) return { status: 'option_not_found' };
        setNativeValue(el, matchedOption.value);
        matchedOption.selected = true;
        updateCustomDropdownVisualFallback(el, matchedOption);
        dispatchFormEvents(el);
        if (highlight) flashHighlight(visualTarget);
        return { status: 'filled', el, appliedValue: matchedOption.value, fieldType: 'select' };
      }

      if (type === 'checkbox') {
        const desired = parseBooleanValue(strVal);
        if (el.checked !== desired) {
          el.focus?.();
          el.click();
          if (el.checked !== desired) {
            el.checked = desired;
            dispatchFormEvents(el);
          }
        }
        if (highlight) flashHighlight(visualTarget);
        return { status: 'filled', el, appliedValue: String(desired), fieldType: 'checkbox' };
      }

      if (type === 'radio') {
        const targetNorm = normalizeMatchText(strVal);
        let radios = [el];
        if (el.name) {
          radios = Array.from(
            document.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`)
          );
        }
        const matchRadio =
          radios.find((r) => normalizeMatchText(r.value) === targetNorm) ||
          radios.find((r) => normalizeMatchText(detectElementLabel(r)) === targetNorm) ||
          radios.find((r) => normalizeMatchText(detectElementLabel(r)).includes(targetNorm));

        if (!matchRadio) return { status: 'option_not_found' };
        matchRadio.focus?.();
        matchRadio.click();
        if (!matchRadio.checked) {
          matchRadio.checked = true;
          dispatchFormEvents(matchRadio);
        }
        if (highlight) flashHighlight(matchRadio.closest('label') || matchRadio);
        return { status: 'filled', el: matchRadio, appliedValue: matchRadio.value, fieldType: 'radio' };
      }

      if (type === 'contenteditable') {
        el.focus?.();
        el.textContent = strVal;
        dispatchFormEvents(el);
        if (highlight) flashHighlight(visualTarget);
        return { status: 'filled', el, appliedValue: strVal, fieldType: 'contenteditable' };
      }

      let finalVal = strVal;
      const expectedFormat = detectExpectedFormat(el);
      if (type === 'date' || (expectedFormat && /d|m|y/i.test(expectedFormat))) {
        finalVal = formatDateForInput(strVal, expectedFormat || 'YYYY-MM-DD');
      } else if (type === 'time') {
        finalVal = normalizeTimeValue(strVal);
      }

      el.focus?.();
      setNativeValue(el, finalVal);
      dispatchFormEvents(el);
      if (highlight) flashHighlight(visualTarget);
      return { status: 'filled', el, appliedValue: finalVal, fieldType: type };
    } catch (err) {
      return { status: 'error', error: err.message };
    }
  }

  async function fillFieldsOnPage(page, valuesMap, { highlight = true, silent = false } = {}) {
    const enabledFields = (page?.fields || []).filter((f) => f.enabled !== false);
    let filledCount = 0;
    let missingCount = 0;
    let skippedCount = 0;
    const unfilledFields = [];
    const filledItems = [];

    // Sequential fill ensures PrimeReact overlays (.p-dropdown-panel, .p-datepicker) never collide
    for (const field of enabledFields) {
      if (!(field.id in valuesMap)) {
        skippedCount++;
        continue;
      }
      const val = valuesMap[field.id];
      const res = await fillSingleField(field, val, highlight);
      if (res.status === 'filled') {
        filledCount++;
        if (
          res.fieldType !== 'primereact-dropdown' &&
          res.fieldType !== 'primereact-selectbutton'
        ) {
          filledItems.push({
            selector: field.selector,
            fallbackSelectors: field.fallbackSelectors || [],
            appliedValue: res.appliedValue,
            rawValue: String(val ?? '').trim(),
            dateParts: res.dateParts || null,
            fieldType: res.fieldType
          });
        }
      } else if (res.status === 'missing') {
        missingCount++;
        unfilledFields.push(field);
      } else {
        skippedCount++;
      }
    }

    if (!silent && filledCount > 0) {
      showToast(`تمت تعبئة ${filledCount} حقل بنجاح`, 'success');
    } else if (!silent && filledCount === 0 && missingCount > 0) {
      showToast('لم يتم العثور على الحقول المحددة في الصفحة الحالية.', 'warning');
    }

    return {
      filledCount,
      missingCount,
      skippedCount,
      totalConfigured: enabledFields.length,
      unfilledFieldIds: unfilledFields.map((f) => f.id),
      filledItems
    };
  }

  function flashHighlight(el) {
    if (!el || !el.style) return;
    const prevOutline = el.style.outline;
    const prevOutlineOffset = el.style.outlineOffset;
    const prevTransition = el.style.transition;
    const prevBg = el.style.backgroundColor;

    el.style.transition = 'outline-color 0.25s ease, background-color 0.25s ease';
    el.style.outline = '2px solid #10b981';
    el.style.outlineOffset = '2px';
    el.style.backgroundColor = 'rgba(16, 185, 129, 0.12)';

    setTimeout(() => {
      el.style.outline = prevOutline;
      el.style.outlineOffset = prevOutlineOffset;
      el.style.backgroundColor = prevBg;
      el.style.transition = prevTransition;
    }, 1700);
  }

  /* =========================================================================
   * 6. Shadow DOM Toast Notification
   * ========================================================================= */

  function showToast(text, variant = 'info') {
    if (!toastHost) {
      toastHost = document.createElement('div');
      toastHost.id = 'sfh-toast-host';
      toastHost.style.cssText =
        'position:fixed;bottom:20px;right:20px;z-index:2147483647;pointer-events:none;';
      toastShadow = toastHost.attachShadow({ mode: 'open' });
      document.documentElement.appendChild(toastHost);
    }

    const bg =
      variant === 'success'
        ? '#059669'
        : variant === 'error'
        ? '#dc2626'
        : variant === 'warning'
        ? '#d97706'
        : '#1d4ed8';

    toastShadow.innerHTML = `
      <style>
        .toast {
          font-family: 'Segoe UI Variable', 'Segoe UI', 'IBM Plex Sans Arabic', Tahoma, sans-serif;
          direction: rtl;
          background: ${bg};
          color: #fff;
          padding: 10px 16px;
          border-radius: 10px;
          font-size: 13px;
          font-weight: 600;
          box-shadow: 0 10px 25px rgba(0,0,0,0.22);
          animation: sfhIn 0.2s ease;
        }
        @keyframes sfhIn {
          from { opacity: 0; transform: translateY(10px); }
          to { opacity: 1; transform: translateY(0); }
        }
      </style>
      <div class="toast">${escapeHtml(text)}</div>
    `;

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastShadow) toastShadow.innerHTML = '';
    }, 3000);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* =========================================================================
   * 7. Interactive Shadow DOM Element Picker & Field Config Modal
   * ========================================================================= */

  function startPicker(config) {
    stopPicker();
    pickerActive = true;
    pickerState = {
      pageId: config.pageId || null,
      pageName: config.pageName || document.title || 'New Page',
      lang: config.language === 'en' ? 'en' : 'ar',
      variables: config.variables || [],
      pickedCount: 0,
      existingSelectors: new Set(config.existingSelectors || [])
    };
    const isEn = pickerState.lang === 'en';
    const dir = isEn ? 'ltr' : 'rtl';

    pickerHost = document.createElement('div');
    pickerHost.id = 'sfh-picker-host';
    pickerHost.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
    pickerShadow = pickerHost.attachShadow({ mode: 'open' });

    pickerShadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: 'Segoe UI Variable', 'Segoe UI', 'IBM Plex Sans Arabic', Tahoma, sans-serif; }
        .bar {
          position: fixed;
          top: 14px;
          left: 50%;
          transform: translateX(-50%);
          background: #0f172a;
          color: #f8fafc;
          direction: rtl;
          padding: 9px 15px;
          border-radius: 999px;
          box-shadow: 0 12px 30px rgba(15, 23, 42, 0.35);
          display: flex;
          align-items: center;
          gap: 11px;
          font-size: 13px;
          pointer-events: auto;
          border: 1px solid rgba(148, 163, 184, 0.25);
        }
        .dot { width: 9px; height: 9px; border-radius: 50%; background: #38bdf8; box-shadow: 0 0 0 4px rgba(56, 189, 248, 0.25); }
        .count { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; padding: 2px 9px; border-radius: 999px; font-weight: 700; font-size: 12px; }
        .done-btn { background: #ef4444; color: #fff; border: none; border-radius: 999px; padding: 5px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }
        .done-btn:hover { background: #dc2626; }
        .highlight-box { position: fixed; border: 2px solid #2563eb; background: rgba(37, 99, 235, 0.13); border-radius: 6px; pointer-events: none; display: none; transition: all 0.06s ease; }
        .highlight-tag { position: fixed; background: #1e293b; color: #fff; font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 6px; direction: rtl; pointer-events: none; display: none; white-space: nowrap; max-width: 300px; overflow: hidden; text-overflow: ellipsis; box-shadow: 0 4px 12px rgba(0,0,0,0.25); }
        .modal-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.52); display: none; align-items: center; justify-content: center; pointer-events: auto; padding: 16px; }
        .modal-backdrop.open { display: flex; }
        .modal { width: 100%; max-width: 450px; background: #ffffff; color: #0f172a; border-radius: 15px; direction: rtl; box-shadow: 0 24px 60px rgba(15, 23, 42, 0.35); overflow: hidden; border: 1px solid #e2e8f0; }
        .modal-header { padding: 13px 16px; background: linear-gradient(135deg, #0f172a, #1e3a8a); color: #fff; display: flex; align-items: center; justify-content: space-between; }
        .modal-header h3 { margin: 0; font-size: 14.5px; font-weight: 700; }
        .modal-close { background: rgba(255,255,255,0.18); border: none; color: #fff; width: 28px; height: 28px; border-radius: 8px; cursor: pointer; font-size: 16px; line-height: 1; }
        .modal-body { padding: 15px 16px; display: flex; flex-direction: column; gap: 11px; }
        .field-meta { font-size: 11px; color: #64748b; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 6px 9px; direction: ltr; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        label.lbl { display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 5px; }
        input[type="text"], select, textarea { width: 100%; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 9px; font-size: 13px; color: #0f172a; background: #fff; outline: none; }
        input[type="text"]:focus, select:focus, textarea:focus { border-color: #1d4ed8; box-shadow: 0 0 0 3px rgba(29, 78, 216, 0.12); }
        .mode-tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
        .mode-btn { border: 1.5px solid #e2e8f0; background: #f8fafc; color: #334155; border-radius: 9px; padding: 8px 6px; font-size: 12px; font-weight: 700; cursor: pointer; }
        .mode-btn.active { border-color: #1d4ed8; background: #eff6ff; color: #1d4ed8; }
        .chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
        .chip { background: #f1f5f9; border: 1px solid #e2e8f0; color: #334155; font-size: 11px; padding: 3px 8px; border-radius: 999px; cursor: pointer; }
        .chip:hover { background: #eff6ff; border-color: #93c5fd; color: #1d4ed8; }
        .modal-footer { padding: 11px 16px 14px; display: flex; gap: 7px; border-top: 1px solid #f1f5f9; }
        .btn { border: none; border-radius: 9px; padding: 8px 13px; font-size: 12.5px; font-weight: 700; cursor: pointer; }
        .btn-primary { background: linear-gradient(135deg, #1d4ed8, #4f46e5); color: #fff; flex: 1; }
        .btn-secondary { background: #e2e8f0; color: #0f172a; }
      </style>

      <div class="bar" id="sfh-bar" style="direction:${dir};">
        <span class="dot"></span>
        <span>${isEn ? 'Click any field or dropdown to add it' : 'انقر على أي حقل أو قائمة لإضافتها'}</span>
        <span class="count" id="sfh-count">0</span>
        <button class="done-btn" id="sfh-stop">${isEn ? 'Done' : 'إنهاء'}</button>
      </div>
      <div class="highlight-box" id="sfh-box"></div>
      <div class="highlight-tag" id="sfh-tag"></div>

      <div class="modal-backdrop" id="sfh-modal-backdrop">
        <div class="modal" role="dialog" aria-modal="true" style="direction:${dir};">
          <div class="modal-header">
            <h3>${isEn ? 'Configure Field' : 'إعداد الحقل'}</h3>
            <button class="modal-close" id="sfh-modal-close">×</button>
          </div>
          <div class="modal-body">
            <div class="field-meta" id="sfh-field-meta"></div>
            <div>
              <label class="lbl" for="sfh-inp-label">${isEn ? 'Field Name' : 'الاسم'}</label>
              <input type="text" id="sfh-inp-label" placeholder="${isEn ? 'Field name' : 'اسم الحقل'}" />
            </div>
            <div>
              <label class="lbl">${isEn ? 'Fill Mode' : 'طريقة التعبئة'}</label>
              <div class="mode-tabs">
                <button type="button" class="mode-btn active" data-mode="static">${isEn ? 'Fixed Value' : 'قيمة ثابتة'}</button>
                <button type="button" class="mode-btn" data-mode="variable">${isEn ? 'Saved' : 'محفوظة'}</button>
                <button type="button" class="mode-btn" data-mode="ai">${isEn ? 'Gemini AI' : 'ذكاء اصطناعي'}</button>
              </div>
            </div>

            <div id="sfh-pane-static">
              <label class="lbl" for="sfh-inp-static">${isEn ? 'Fixed Value' : 'القيمة الثابتة'}</label>
              <div id="sfh-static-input-wrap"></div>
              <div class="chips" id="sfh-date-chips" style="display:none;">
                <span class="chip" data-static="{today}">${isEn ? 'Today ({today})' : 'تاريخ اليوم ({today})'}</span>
                <span class="chip" data-static="{tomorrow}">${isEn ? 'Tomorrow ({tomorrow})' : 'تاريخ الغد ({tomorrow})'}</span>
              </div>
            </div>

            <div id="sfh-pane-variable" style="display:none;">
              <label class="lbl" for="sfh-inp-var">${isEn ? 'Saved Value' : 'القيمة المحفوظة'}</label>
              <select id="sfh-inp-var"></select>
            </div>

            <div id="sfh-pane-ai" style="display:none;">
              <label class="lbl" for="sfh-inp-ai">${isEn ? 'Extraction Instructions' : 'تعليمات الاستخراج'}</label>
              <textarea id="sfh-inp-ai" rows="2" placeholder="${isEn ? 'What should AI extract for this field?' : 'ما الذي يستخرجه الذكاء الاصطناعي لهذا الحقل؟'}"></textarea>
              <div class="chips" id="sfh-ai-chips">
                <span class="chip" data-prompt="استخرج مطار المغادرة من العراق من التذكرة واختر الفرع المطابق من القائمة">${isEn ? 'Departure Airport' : 'فرع المطار'}</span>
                <span class="chip" data-prompt="استخرج بلد الوجهة النهائية من التذكرة واختر البلد المطابق من القائمة">${isEn ? 'Destination Country' : 'بلد الوجهة'}</span>
                <span class="chip" data-prompt="استخرج اسم شركة الطيران من التذكرة">${isEn ? 'Airline' : 'شركة الطيران'}</span>
                <span class="chip" data-prompt="استخرج تاريخ السفر من التذكرة">${isEn ? 'Travel Date' : 'تاريخ السفر'}</span>
                <span class="chip" data-prompt="استخرج وقت إقلاع الرحلة بصيغة 24 ساعة HH:MM">${isEn ? 'Flight Time' : 'وقت الرحلة'}</span>
                <span class="chip" data-prompt="رقم جواز السفر (Passport Number) بالأحرف والأرقام الإنجليزية فقط">${isEn ? 'Passport No.' : 'رقم الجواز'}</span>
                <span class="chip" data-prompt="الاسم الأول بالإنجليزية كما يظهر في جواز السفر">${isEn ? 'First Name' : 'الاسم الأول'}</span>
                <span class="chip" data-prompt="اسم العائلة بالإنجليزية كما يظهر في جواز السفر">${isEn ? 'Last Name' : 'اسم العائلة'}</span>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-primary" id="sfh-save-more">${isEn ? 'Save & Pick Next' : 'حفظ وتحديد آخر'}</button>
            <button type="button" class="btn btn-secondary" id="sfh-save-done">${isEn ? 'Save & Finish' : 'حفظ وإنهاء'}</button>
            <button type="button" class="btn btn-secondary" id="sfh-cancel-modal">${isEn ? 'Cancel' : 'إلغاء'}</button>
          </div>
        </div>
      </div>
    `;

    document.documentElement.appendChild(pickerHost);

    pickerShadow.getElementById('sfh-stop').addEventListener('click', stopPicker);
    pickerShadow.getElementById('sfh-modal-close').addEventListener('click', closePickerModal);
    pickerShadow.getElementById('sfh-cancel-modal').addEventListener('click', closePickerModal);

    pickerShadow.querySelectorAll('.mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => setPickerModalMode(btn.dataset.mode));
    });

    pickerShadow.querySelectorAll('#sfh-ai-chips .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        pickerShadow.getElementById('sfh-inp-ai').value = chip.dataset.prompt;
      });
    });

    pickerShadow.querySelectorAll('#sfh-date-chips .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const inp = pickerShadow.getElementById('sfh-inp-static');
        if (inp) inp.value = chip.dataset.static;
      });
    });

    pickerShadow.getElementById('sfh-save-more').addEventListener('click', () => savePickerModal(false));
    pickerShadow.getElementById('sfh-save-done').addEventListener('click', () => savePickerModal(true));

    document.addEventListener('mousemove', onPickerMouseMove, true);
    document.addEventListener('click', onPickerClick, true);
    document.addEventListener('mousedown', onPickerMouseDown, true);
    document.addEventListener('keydown', onPickerKeyDown, true);
  }

  function stopPicker() {
    pickerActive = false;
    hoveredEl = null;
    activeModalEl = null;
    document.removeEventListener('mousemove', onPickerMouseMove, true);
    document.removeEventListener('click', onPickerClick, true);
    document.removeEventListener('mousedown', onPickerMouseDown, true);
    document.removeEventListener('keydown', onPickerKeyDown, true);
    if (pickerHost) {
      pickerHost.remove();
      pickerHost = null;
      pickerShadow = null;
    }
    initPageAutomation(true);
  }

  function onPickerKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (activeModalEl) closePickerModal();
      else stopPicker();
    }
  }

  function onPickerMouseMove(e) {
    if (!pickerActive || activeModalEl) return;
    const rawTarget = document.elementFromPoint(e.clientX, e.clientY);
    const target = resolveFillableTarget(rawTarget);
    hoveredEl = target;

    const box = pickerShadow.getElementById('sfh-box');
    const tag = pickerShadow.getElementById('sfh-tag');

    if (!target) {
      box.style.display = 'none';
      tag.style.display = 'none';
      return;
    }

    const visual = getVisualElement(target);
    const rect = visual.getBoundingClientRect();
    box.style.display = 'block';
    box.style.top = `${rect.top - 2}px`;
    box.style.left = `${rect.left - 2}px`;
    box.style.width = `${rect.width + 4}px`;
    box.style.height = `${rect.height + 4}px`;

    const label = detectElementLabel(target);
    const fType = getFieldType(target);
    tag.textContent = `${label} (${fType})`;
    tag.style.display = 'block';
    tag.style.top = `${Math.max(8, rect.top - 28)}px`;
    tag.style.left = `${Math.max(8, Math.min(window.innerWidth - 260, rect.left))}px`;
  }

  function onPickerMouseDown(e) {
    if (!pickerActive || activeModalEl) return;
    if (e.target === pickerHost || e.composedPath().includes(pickerHost)) return;
    const target = resolveFillableTarget(e.target);
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onPickerClick(e) {
    if (!pickerActive || activeModalEl) return;
    if (e.target === pickerHost || e.composedPath().includes(pickerHost)) return;

    const target = resolveFillableTarget(e.target);
    if (!target) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    openPickerModal(target);
  }

  function setPickerModalMode(mode) {
    pickerShadow.querySelectorAll('.mode-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === mode);
    });
    pickerShadow.getElementById('sfh-pane-static').style.display = mode === 'static' ? 'block' : 'none';
    pickerShadow.getElementById('sfh-pane-variable').style.display = mode === 'variable' ? 'block' : 'none';
    pickerShadow.getElementById('sfh-pane-ai').style.display = mode === 'ai' ? 'block' : 'none';
    pickerState.currentMode = mode;
  }

  async function openPickerModal(el) {
    activeModalEl = el;
    const label = detectElementLabel(el);
    const fieldType = getFieldType(el);
    const expectedFormat = detectExpectedFormat(el);
    const { selector, fallbackSelectors } = generateSelectors(el);

    pickerShadow.getElementById('sfh-box').style.display = 'none';
    pickerShadow.getElementById('sfh-tag').style.display = 'none';

    // Capture live options (briefly peeks PrimeReact .p-dropdown if needed)
    const options = await extractFieldOptionsAsync(el);

    pickerState.pendingField = {
      label,
      fieldType,
      expectedFormat,
      selector,
      fallbackSelectors,
      options
    };

    const optNote = options.length > 0 ? `  |  ${options.length} options` : '';
    const fmtNote = expectedFormat ? `  |  ${expectedFormat}` : '';
    pickerShadow.getElementById('sfh-field-meta').textContent = `${fieldType.toUpperCase()}  |  ${selector}${optNote}${fmtNote}`;
    pickerShadow.getElementById('sfh-inp-label').value = label;
    pickerShadow.getElementById('sfh-inp-ai').value = suggestAiPrompt(label, fieldType, expectedFormat);

    // Show quick {today}/{tomorrow} chips for date inputs
    const isDateField = fieldType === 'date' || Boolean(expectedFormat && /d|m|y/i.test(expectedFormat));
    pickerShadow.getElementById('sfh-date-chips').style.display = isDateField ? 'flex' : 'none';

    const staticWrap = pickerShadow.getElementById('sfh-static-input-wrap');
    if (options.length > 0) {
      const optsHtml = options
        .map(
          (o) =>
            `<option value="${escapeHtml(o.value)}">${escapeHtml(o.text || o.value)}</option>`
        )
        .join('');
      staticWrap.innerHTML = `<select id="sfh-inp-static">${optsHtml}</select>`;
      const currentVal = isPrimeDropdown(el)
        ? (el.querySelector('.p-dropdown-label')?.textContent || '').trim()
        : el.value || '';
      if (currentVal) {
        const selEl = pickerShadow.getElementById('sfh-inp-static');
        if (Array.from(selEl.options).some((o) => o.value === currentVal)) {
          selEl.value = currentVal;
        }
      }
    } else if (fieldType === 'checkbox') {
      staticWrap.innerHTML = `
        <select id="sfh-inp-static">
          <option value="true">محدد (نعم)</option>
          <option value="false">غير محدد (لا)</option>
        </select>`;
      pickerShadow.getElementById('sfh-inp-static').value = String(el.checked);
    } else {
      const currentVal = fieldType === 'contenteditable' ? el.textContent.trim() : el.value || '';
      staticWrap.innerHTML = `<input type="text" id="sfh-inp-static" value="${escapeHtml(currentVal)}" placeholder="${isDateField ? 'مثال: {today} أو 30-11-2026' : 'القيمة الثابتة...'}" />`;
    }

    const varSelect = pickerShadow.getElementById('sfh-inp-var');
    if (pickerState.variables.length === 0) {
      varSelect.innerHTML = `<option value="">لا توجد قيم محفوظة بعد</option>`;
    } else {
      varSelect.innerHTML = pickerState.variables
        .map((v) => {
          const preview =
            v.kind === 'random_list'
              ? `قائمة عشوائية (${(v.items || []).length} خيار)`
              : v.kind === 'random_phone'
              ? `رقم عشوائي ${v.digitLength || 10} خانات (${(v.prefixes || ['77', '78']).join('/')})`
              : v.value;
          return `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)} — (${escapeHtml(preview)})</option>`;
        })
        .join('');
    }

    setPickerModalMode('static');
    pickerShadow.getElementById('sfh-modal-backdrop').classList.add('open');
  }

  function closePickerModal() {
    activeModalEl = null;
    if (pickerShadow) {
      pickerShadow.getElementById('sfh-modal-backdrop').classList.remove('open');
    }
  }

  async function savePickerModal(finishAfter) {
    const mode = pickerState.currentMode || 'static';
    const label = pickerShadow.getElementById('sfh-inp-label').value.trim() || pickerState.pendingField.label;
    const staticValue = pickerShadow.getElementById('sfh-inp-static')?.value ?? '';
    const variableId = pickerShadow.getElementById('sfh-inp-var')?.value ?? '';
    const aiPrompt = pickerShadow.getElementById('sfh-inp-ai')?.value.trim() ?? '';

    const fieldPayload = {
      ...pickerState.pendingField,
      label,
      mode,
      staticValue: mode === 'static' ? staticValue : '',
      variableId: mode === 'variable' ? variableId : '',
      aiPrompt:
        mode === 'ai'
          ? aiPrompt || suggestAiPrompt(label, pickerState.pendingField.fieldType, pickerState.pendingField.expectedFormat)
          : '',
      enabled: true
    };

    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'SAVE_PICKED_FIELD',
        pageId: pickerState.pageId,
        pageName: pickerState.pageName,
        pageUrl: window.location.href,
        field: fieldPayload
      });

      if (!resp?.ok) {
        showToast(resp?.error || 'فشل حفظ الحقل.', 'error');
        return;
      }

      pickerState.pageId = resp.page.id;
      pickerState.pickedCount += 1;
      pickerShadow.getElementById('sfh-count').textContent = `${pickerState.pickedCount} حقل`;

      flashHighlight(getVisualElement(activeModalEl));
      showToast(`تم حفظ الحقل "${label}"`, 'success');
      closePickerModal();

      if (finishAfter) stopPicker();
    } catch (err) {
      showToast(err?.message || 'حدث خطأ أثناء حفظ الحقل.', 'error');
    }
  }

  /* =========================================================================
   * 8. Unified Floating Quick-Fill Widget
   * ========================================================================= */

  function removeFloatingWidget() {
    if (floatingHost) {
      floatingHost.remove();
      floatingHost = null;
      floatingShadow = null;
    }
  }

  function renderFloatingWidget(page, resolvedValues, settings, cacheEntry) {
    removeFloatingWidget();
    if (!page || !settings?.showFloatingButton || page.showFloatingButton === false) return;
    if (floatingDismissedForUrl === window.location.href) return;
    if (pickerActive) return;

    const enabledFields = (page.fields || []).filter((f) => f.enabled !== false);
    if (enabledFields.length === 0) return;

    const aiCount = enabledFields.filter((f) => f.mode === 'ai').length;
    const hasCache = Boolean(cacheEntry && cacheEntry.extractedCount > 0);

    floatingHost = document.createElement('div');
    floatingHost.id = 'sfh-floating-host';
    floatingHost.style.cssText = 'position:fixed;bottom:18px;left:18px;z-index:2147483640;';
    floatingShadow = floatingHost.attachShadow({ mode: 'open' });

    floatingShadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: 'Segoe UI Variable', 'Segoe UI', 'IBM Plex Sans Arabic', Tahoma, sans-serif; }
        .wrap { direction: rtl; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
        .pill { display: flex; align-items: center; gap: 5px; background: #0f172a; color: #fff; padding: 5px 7px; border-radius: 999px; box-shadow: 0 10px 26px rgba(15, 23, 42, 0.28); border: 1px solid rgba(148, 163, 184, 0.22); }
        .pill-btn { border: none; border-radius: 999px; padding: 6px 13px; font-size: 12px; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; background: linear-gradient(135deg, #1d4ed8, #4f46e5); color: #fff; transition: opacity 0.15s; }
        .pill-btn:hover { opacity: 0.92; }
        .pill-cache { background: #059669; }
        .btn-close { background: transparent; color: #94a3b8; border: none; width: 24px; height: 24px; border-radius: 50%; cursor: pointer; font-size: 15px; }
        .btn-close:hover { background: rgba(255,255,255,0.12); color: #fff; }
        .drawer { width: 300px; background: #fff; color: #0f172a; border-radius: 13px; padding: 13px; box-shadow: 0 16px 36px rgba(15, 23, 42, 0.24); border: 1px solid #e2e8f0; display: none; flex-direction: column; gap: 9px; }
        .drawer.open { display: flex; }
        .drawer-title { font-size: 13px; font-weight: 700; display: flex; justify-content: space-between; align-items: center; }
        .cache-strip { display: flex; align-items: center; justify-content: space-between; gap: 6px; background: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 8px; padding: 6px 8px; font-size: 11.5px; color: #065f46; }
        .cache-strip-btns { display: flex; gap: 4px; }
        .mini-fill { border: none; background: #059669; color: #fff; border-radius: 6px; padding: 4px 8px; font-size: 11px; font-weight: 600; cursor: pointer; }
        .mini-clear { border: 1px solid #fecaca; background: #fff; color: #dc2626; border-radius: 6px; padding: 4px 7px; font-size: 11px; font-weight: 600; cursor: pointer; }
        .dropzone { border: 1.5px dashed #93c5fd; border-radius: 9px; padding: 10px; text-align: center; font-size: 12px; font-weight: 600; color: #1e3a8a; background: #f8faff; cursor: pointer; }
        .dropzone:hover { border-color: #1d4ed8; background: #eff6ff; }
        .file-list { font-size: 11px; color: #1d4ed8; font-weight: 600; }
        textarea { width: 100%; border: 1px solid #cbd5e1; border-radius: 8px; padding: 7px 9px; font-size: 12px; resize: vertical; outline: none; }
        .run-btn { width: 100%; border: none; border-radius: 9px; padding: 9px; background: linear-gradient(135deg, #1d4ed8, #4f46e5); color: #fff; font-size: 12.5px; font-weight: 700; cursor: pointer; }
        .run-btn:disabled { opacity: 0.6; cursor: wait; }
        .ic { width: 14px; height: 14px; }
      </style>

      <div class="wrap">
        <div class="drawer" id="sfh-ai-drawer">
          <div class="drawer-title">
            <span>تعبئة الصفحة (${enabledFields.length})</span>
            <button class="btn-close" id="sfh-drawer-close" style="color:#475569;">×</button>
          </div>
          ${
            hasCache
              ? `
            <div class="cache-strip">
              <span>الكاش (${cacheEntry.extractedCount} حقل)</span>
              <div class="cache-strip-btns">
                <button class="mini-fill" id="sfh-drawer-cache-fill">إعادة تعبئة</button>
                <button class="mini-clear" id="sfh-drawer-cache-clear">تفريغ</button>
              </div>
            </div>
          `
              : ''
          }
          <label class="dropzone" id="sfh-dropzone">
            <input type="file" id="sfh-file-input" accept="image/*,application/pdf" multiple style="display:none;" />
            <div>ارفع صورة أو PDF (أو Ctrl+V)</div>
          </label>
          <div class="file-list" id="sfh-file-list"></div>
          <textarea id="sfh-extra-text" rows="1" placeholder="نص إضافي (اختياري)..."></textarea>
          <button class="run-btn" id="sfh-run-unified">تعبئة الصفحة</button>
        </div>

        <div class="pill">
          <button class="pill-btn" id="sfh-main-trigger">
            <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
            <span>تعبئة (${enabledFields.length})</span>
          </button>
          ${
            hasCache
              ? `<button class="pill-btn pill-cache" id="sfh-quick-cache" title="إعادة تعبئة من الكاش">
                  <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
                  <span>كاش</span>
                </button>`
              : ''
          }
          <button class="btn-close" id="sfh-dismiss" title="إخفاء">×</button>
        </div>
      </div>
    `;

    document.documentElement.appendChild(floatingHost);

    const selectedFiles = [];
    const updateFileList = () => {
      const listEl = floatingShadow.getElementById('sfh-file-list');
      listEl.textContent = selectedFiles.length === 0 ? '' : selectedFiles.map((f) => f.name).join('، ');
    };

    const readFileAsBase64 = (file) =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          const base64 = result.includes(',') ? result.split(',')[1] : result;
          resolve({ name: file.name || 'image.png', mimeType: file.type || 'image/jpeg', base64Data: base64 });
        };
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });

    floatingShadow.getElementById('sfh-dismiss')?.addEventListener('click', () => {
      floatingDismissedForUrl = window.location.href;
      removeFloatingWidget();
    });

    const drawer = floatingShadow.getElementById('sfh-ai-drawer');

    const runCacheFill = async () => {
      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'FILL_FROM_CACHE',
          pageId: page.id,
          includeStatic: true
        });
        if (!resp?.ok) showToast(resp?.error || 'فشلت إعادة التعبئة', 'error');
        else drawer.classList.remove('open');
      } catch (err) {
        showToast(err?.message || 'حدث خطأ', 'error');
      }
    };

    floatingShadow.getElementById('sfh-quick-cache')?.addEventListener('click', runCacheFill);
    floatingShadow.getElementById('sfh-drawer-cache-fill')?.addEventListener('click', runCacheFill);
    floatingShadow.getElementById('sfh-drawer-cache-clear')?.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: 'CLEAR_PAGE_CACHE', pageId: page.id });
      showToast('تم تفريغ الكاش', 'success');
      initPageAutomation(true);
    });

    floatingShadow.getElementById('sfh-main-trigger')?.addEventListener('click', async () => {
      if (aiCount > 0) {
        drawer.classList.toggle('open');
      } else {
        try {
          const resp = await chrome.runtime.sendMessage({
            type: 'FILL_STATIC_ONLY',
            pageId: page.id
          });
          if (!resp?.ok) showToast(resp?.error || 'فشلت التعبئة', 'error');
        } catch (err) {
          showToast(err?.message || 'حدث خطأ', 'error');
        }
      }
    });

    floatingShadow.getElementById('sfh-drawer-close')?.addEventListener('click', () => {
      drawer.classList.remove('open');
    });

    floatingShadow.getElementById('sfh-file-input')?.addEventListener('change', async (e) => {
      for (const file of Array.from(e.target.files || [])) {
        selectedFiles.push(await readFileAsBase64(file));
      }
      updateFileList();
    });

    drawer?.addEventListener('paste', async (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            selectedFiles.push(await readFileAsBase64(blob));
            updateFileList();
          }
        }
      }
    });

    const runBtn = floatingShadow.getElementById('sfh-run-unified');
    runBtn?.addEventListener('click', async () => {
      const extraText = floatingShadow.getElementById('sfh-extra-text').value.trim();
      runBtn.disabled = true;
      runBtn.textContent = 'جاري التعبئة...';

      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'FILL_PAGE_UNIFIED',
          pageId: page.id,
          files: selectedFiles,
          extraText,
          includeStatic: true
        });
        if (!resp?.ok) {
          showToast(resp?.error || 'فشلت عملية التعبئة.', 'error');
        } else {
          drawer.classList.remove('open');
          initPageAutomation(true);
        }
      } catch (err) {
        showToast(err?.message || 'حدث خطأ أثناء الاتصال.', 'error');
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = 'تعبئة الصفحة';
      }
    });
  }

  /* =========================================================================
   * 9. Auto-Fill on Page Load & Multi-Step / Tabbed SPA Observer
   * ========================================================================= */

  function stopAutoFillObserver() {
    if (autoFillObserver) {
      autoFillObserver.disconnect();
      autoFillObserver = null;
    }
  }

  async function initPageAutomation(forceRefreshWidget = false) {
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'GET_PAGE_CONTEXT',
        url: window.location.href
      });
      if (!resp?.ok || resp.licensed === false) {
        stopAutoFillObserver();
        removeFloatingWidget();
        return;
      }

      const matchedPage = resp.matchedPages?.[0];
      if (!matchedPage) {
        stopAutoFillObserver();
        removeFloatingWidget();
        return;
      }

      const resolvedValues = resp.resolvedByPage?.[matchedPage.id] || {};
      const cacheEntry = resp.cacheByPage?.[matchedPage.id] || null;
      const settings = resp.settings || {};

      renderFloatingWidget(matchedPage, resolvedValues, settings, cacheEntry);

      if (
        !forceRefreshWidget &&
        matchedPage.autoFillOnLoad &&
        lastAutoFilledUrl !== window.location.href
      ) {
        lastAutoFilledUrl = window.location.href;
        const delay = Number(settings.autoFillDelayMs) || 600;
        const autoFillValues = {
          ...resolvedValues,
          ...(cacheEntry?.aiValues || {})
        };
        scheduleAutoFillWithRetries(matchedPage, autoFillValues, settings, delay);
      }
    } catch {}
  }

  function scheduleAutoFillWithRetries(page, allValues, settings, initialDelay) {
    stopAutoFillObserver();

    const remainingValues = {};
    for (const [k, v] of Object.entries(allValues || {})) {
      if (String(v ?? '').trim() !== '') remainingValues[k] = v;
    }
    if (Object.keys(remainingValues).length === 0) return;

    const targetUrl = window.location.href;
    let running = false;

    const attemptFill = async (silent) => {
      if (running || window.location.href !== targetUrl) return;
      if (Object.keys(remainingValues).length === 0) {
        stopAutoFillObserver();
        return;
      }
      running = true;
      try {
        const result = await fillFieldsOnPage(page, remainingValues, {
          highlight: settings.highlightFilledFields !== false,
          silent
        });

        if (result.filledItems.length > 0) {
          chrome.runtime.sendMessage({ type: 'SYNC_MAIN_WORLD', filledItems: result.filledItems }).catch(() => {});
        }

        const missingSet = new Set(result.unfilledFieldIds || []);
        for (const id of Object.keys(remainingValues)) {
          if (!missingSet.has(id)) {
            delete remainingValues[id];
          }
        }

        if (Object.keys(remainingValues).length === 0) {
          stopAutoFillObserver();
        }
      } finally {
        running = false;
      }
    };

    // Initial attempt after delay, then watch DOM mutations for SPA tabs / multi-step wizards (e.g. Step 1 -> Step 2)
    setTimeout(async () => {
      await attemptFill(false);
      if (Object.keys(remainingValues).length === 0 || window.location.href !== targetUrl) return;

      let debounceTimer = null;
      autoFillObserver = new MutationObserver(() => {
        if (window.location.href !== targetUrl || Object.keys(remainingValues).length === 0) {
          stopAutoFillObserver();
          return;
        }
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => attemptFill(true), 350);
      });
      autoFillObserver.observe(document.body, { childList: true, subtree: true });
    }, initialDelay);
  }

  let observedUrl = window.location.href;
  const checkUrlChange = () => {
    if (window.location.href !== observedUrl) {
      observedUrl = window.location.href;
      lastAutoFilledUrl = '';
      stopAutoFillObserver();
      initPageAutomation(false);
    }
  };
  window.addEventListener('popstate', checkUrlChange);
  window.addEventListener('hashchange', checkUrlChange);
  setInterval(checkUrlChange, 1200);

  /* =========================================================================
   * 10. Message Listener from Popup / Background (supports async handlers!)
   * ========================================================================= */

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.type) {
      case 'START_PICKER': {
        startPicker(message);
        sendResponse({ ok: true });
        return false;
      }

      case 'STOP_PICKER': {
        stopPicker();
        sendResponse({ ok: true });
        return false;
      }

      case 'SCAN_PAGE_FIELDS': {
        const fields = scanPageFields();
        sendResponse({ ok: true, fields });
        return false;
      }

      case 'GET_LIVE_FIELD_METADATA':
      case 'GET_LIVE_FIELD_OPTIONS': {
        (async () => {
          const metaByFieldId = {};
          const optionsByFieldId = {};
          for (const field of message.fields || []) {
            const el = findElementForField(field);
            if (el) {
              const options = await extractFieldOptionsAsync(el);
              const expectedFormat = detectExpectedFormat(el);
              const fieldType = getFieldType(el);
              metaByFieldId[field.id] = { options, expectedFormat, fieldType };
              if (options.length > 0) {
                optionsByFieldId[field.id] = options;
              }
            }
          }
          sendResponse({ ok: true, metaByFieldId, optionsByFieldId });
        })();
        return true; // Keep channel open for async option lookup
      }

      case 'FILL_FIELDS': {
        (async () => {
          const result = await fillFieldsOnPage(message.page, message.values || {}, {
            highlight: message.highlight !== false
          });
          sendResponse({ ok: true, ...result });
        })();
        return true; // Keep channel open for async PrimeReact filling
      }

      case 'REFRESH_WIDGET': {
        initPageAutomation(true);
        sendResponse({ ok: true });
        return false;
      }

      default:
        return false;
    }
  });

  initPageAutomation(false);
})();
