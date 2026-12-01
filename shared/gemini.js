/**
 * Google Gemini API client:
 * - Automatic model discovery (prioritizing fast & lightweight Lite models)
 * - Structured multimodal extraction for web form autofill
 */

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

export function resolveModelName(settings) {
  if (!settings) return 'gemini-2.5-flash-lite';
  if (settings.geminiModel === 'custom' && settings.customModel?.trim()) {
    return settings.customModel.trim();
  }
  return settings.geminiModel || 'gemini-2.5-flash-lite';
}

const PLACEHOLDER_OPTION_REGEX = /^(أختر|اختر|إختر|select|choose|--.*--|---)$/i;

/**
 * Discovers available Gemini generateContent models from Google API,
 * filtering out non-multimodal/specialized models and ranking Lite models first.
 */
export async function listAvailableGeminiModels(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('يرجى إدخال مفتاح Gemini API أولاً.');
  }

  const endpoint = `${GEMINI_BASE_URL}?key=${encodeURIComponent(apiKey.trim())}&pageSize=100`;
  const response = await fetch(endpoint, { method: 'GET' });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw formatGeminiError(response.status, errText);
  }

  const data = await response.json();
  const rawModels = Array.isArray(data?.models) ? data.models : [];

  const excludedPattern = /(embedding|aqa|imagen|veo|tts|audio|robotics|computer-use|deep-research|learnlm)/i;

  const filtered = rawModels
    .filter((m) => {
      const methods = m.supportedGenerationMethods || [];
      if (!methods.includes('generateContent')) return false;
      const id = (m.name || '').replace(/^models\//, '');
      if (!id.toLowerCase().startsWith('gemini-')) return false;
      if (excludedPattern.test(id)) return false;
      return true;
    })
    .map((m) => {
      const id = (m.name || '').replace(/^models\//, '');
      const lower = id.toLowerCase();
      const isLite = lower.includes('lite');
      const isFlash = lower.includes('flash');
      const isPreview = lower.includes('preview') || lower.includes('exp');
      const versionMatch = lower.match(/gemini-(\d+(?:\.\d+)?)/);
      const versionNum = versionMatch ? parseFloat(versionMatch[1]) : 0;

      // Score: Lite models first (recommended), then newest Flash, then Pro; stable slightly above preview
      let score = 0;
      if (isLite) score += 1000;
      else if (isFlash) score += 500;
      else score += 200;

      score += versionNum * 50;
      if (!isPreview) score += 20;

      return {
        id,
        displayName: m.displayName || id,
        isLite,
        recommended: isLite && !isPreview,
        score
      };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  // Ensure at least the top Lite model is marked recommended even if only preview Lite exists
  if (filtered.length > 0 && !filtered.some((m) => m.recommended)) {
    const firstLite = filtered.find((m) => m.isLite);
    if (firstLite) firstLite.recommended = true;
    else filtered[0].recommended = true;
  }

  return filtered.map(({ id, displayName, isLite, recommended }) => ({
    id,
    displayName,
    isLite,
    recommended
  }));
}

/**
 * Builds the structured extraction prompt for Gemini based on the configured AI fields.
 */
function buildExtractionPrompt(aiFields, extraText, extraGlobalInstructions) {
  const fieldSpecs = aiFields.map((field) => {
    const spec = {
      id: field.id,
      label: field.label,
      fieldType: field.fieldType || 'text',
      instructions: field.aiPrompt || field.label
    };
    if (field.expectedFormat) {
      spec.expectedFormat = field.expectedFormat;
    }
    if (Array.isArray(field.options) && field.options.length > 0) {
      spec.allowedOptions = field.options
        .filter((opt) => {
          const val = String(opt.value ?? '').trim();
          const txt = String(opt.text ?? '').trim();
          if (val === '' && (!txt || PLACEHOLDER_OPTION_REGEX.test(txt))) return false;
          if ((val === '0' || val === '-1') && PLACEHOLDER_OPTION_REGEX.test(txt)) return false;
          return true;
        })
        .slice(0, 400)
        .map((opt) => ({
          value: opt.value,
          text: opt.text
        }));
    }
    return spec;
  });

  const lines = [
    'You are a highly accurate document & image data extraction assistant for web form autofill.',
    'Analyze ALL attached images/documents (such as flight tickets, boarding passes, passports, ID cards, visas, or forms) and any provided text.',
    'Extract the requested value for EACH field listed in the JSON specification below.',
    '',
    'Strict Rules:',
    '1. Return ONLY a valid JSON object where each key is the exact field "id" from the specification, and the value is the extracted string (or empty string "" if truly not found).',
    '2. For dropdown/select fields that include "allowedOptions":',
    '   - Match intelligently across languages, abbreviations, and IATA airport/airline/country codes (e.g. BGW -> مطار بغداد, BSR -> مطار البصرة, NJF -> مطار النجف, KIK -> مطار كركوك, EBL -> أربيل, IST/SAW -> تركيا, DXB/AUH/SHJ -> الامارات, AMM -> الاردن, CAI -> مصر, BEY -> لبنان, DOH -> قطر, KWI -> الكويت, RUH/JED/MED -> السعودية).',
    '   - Return the EXACT "value" string from the best matching entry in "allowedOptions" (or its exact "text" if value is empty).',
    '3. For date fields:',
    '   - If "expectedFormat" is specified (such as "dd/mm/yyyy" or "dd-mm-yyyy"), strictly follow that format (e.g. "30-11-2026" for dd-mm-yyyy or "30/11/2026" for dd/mm/yyyy).',
    '   - Otherwise, for fieldType "date", format as YYYY-MM-DD.',
    '4. For time fields (fieldType: "time"), ALWAYS return 24-hour format HH:MM (e.g. "14:30", "08:05") with leading zeros.',
    '5. For checkbox fields (fieldType: "checkbox"), return "true" or "false".',
    '6. For passports, cross-check MRZ lines to verify passport numbers, dates, nationality, gender, and spelling.',
    '7. Output pure JSON only — no markdown fences or commentary.'
  ];

  if (extraGlobalInstructions && extraGlobalInstructions.trim()) {
    lines.push('', `Global User Preferences: ${extraGlobalInstructions.trim()}`);
  }

  if (extraText && extraText.trim()) {
    lines.push('', 'Additional User-Provided Text:', extraText.trim());
  }

  lines.push('', 'Fields to extract (JSON spec):', JSON.stringify(fieldSpecs, null, 2));
  return lines.join('\n');
}

function buildResponseSchema(aiFields) {
  const properties = {};
  const required = [];
  for (const f of aiFields) {
    properties[f.id] = {
      type: 'STRING',
      description: f.aiPrompt || f.label || f.id
    };
    required.push(f.id);
  }
  return {
    type: 'OBJECT',
    properties,
    required
  };
}

function parseJsonResponse(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('لم يُرجع الذكاء الاصطناعي أي نص.');
  }
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch) {
      return JSON.parse(fenceMatch[1].trim());
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('تعذر قراءة استجابة JSON من Gemini.');
  }
}

export async function extractFieldsWithGemini({
  apiKey,
  model,
  aiFields,
  files = [],
  extraText = '',
  extraGlobalInstructions = ''
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('يرجى إدخال مفتاح Google Gemini API في الإعدادات أولاً.');
  }

  if (!Array.isArray(aiFields) || aiFields.length === 0) {
    return {};
  }

  if ((!files || files.length === 0) && (!extraText || !extraText.trim())) {
    throw new Error('يرجى رفع صورة أو مستند أو كتابة نص للتحليل.');
  }

  const promptText = buildExtractionPrompt(aiFields, extraText, extraGlobalInstructions);
  const parts = [{ text: promptText }];

  for (const file of files) {
    if (!file || !file.base64Data) continue;
    parts.push({
      inline_data: {
        mime_type: file.mimeType || 'image/jpeg',
        data: file.base64Data
      }
    });
  }

  const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;

  const bodyWithSchema = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: buildResponseSchema(aiFields)
    }
  };

  let response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyWithSchema)
  });

  if (response.status === 400) {
    const errText = await response.text().catch(() => '');
    if (errText.includes('responseSchema') || errText.includes('response_schema')) {
      const fallbackBody = {
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      };
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fallbackBody)
      });
    } else {
      throw formatGeminiError(response.status, errText);
    }
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw formatGeminiError(response.status, errText);
  }

  const data = await response.json();
  const candidate = data?.candidates?.[0];

  if (!candidate) {
    const blockReason = data?.promptFeedback?.blockReason;
    throw new Error(
      blockReason
        ? `تم حظر الطلب (${blockReason}).`
        : 'لم يُرجع Gemini أي نتائج. تأكد من وضوح الصورة.'
    );
  }

  const textParts = (candidate.content?.parts || [])
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');

  const parsed = parseJsonResponse(textParts);

  const cleaned = {};
  for (const field of aiFields) {
    const rawVal = parsed[field.id];
    cleaned[field.id] = rawVal === null || rawVal === undefined ? '' : String(rawVal).trim();
  }

  return cleaned;
}

export async function testGeminiConnection(apiKey, model) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('يرجى إدخال مفتاح API أولاً.');
  }

  const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'Reply with OK only.' }] }],
      generationConfig: { maxOutputTokens: 10 }
    })
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw formatGeminiError(response.status, errText);
  }

  return { ok: true, model };
}

function formatGeminiError(status, rawBody) {
  let detail = '';
  try {
    const parsed = JSON.parse(rawBody);
    detail = parsed?.error?.message || '';
  } catch {
    detail = rawBody.slice(0, 200);
  }

  if (status === 400 && /API key not valid/i.test(detail)) {
    return new Error('مفتاح Gemini API غير صالح.');
  }
  if (status === 403) {
    return new Error(`تم رفض الوصول (403): ${detail || 'تحقق من صلاحيات المفتاح.'}`);
  }
  if (status === 404) {
    return new Error(`النموذج غير متوفر (404): ${detail || 'اختر نموذجاً آخر من القائمة.'}`);
  }
  if (status === 429) {
    return new Error('تم تجاوز حد الطلبات (429). حاول مجدداً بعد قليل.');
  }
  return new Error(`خطأ Gemini (${status}): ${detail || 'حدث خطأ غير متوقع.'}`);
}
