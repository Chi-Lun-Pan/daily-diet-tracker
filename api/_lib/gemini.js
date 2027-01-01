const AUTO_MODEL_PRIORITY = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-2.5-pro',
  'gemini-3.1-pro-preview',
  'gemini-4-carbon'
];

const MODEL_ID_REGEX = /^[a-zA-Z0-9._-]{2,80}$/;

export function getServerGeminiKey() {
  return (process.env.GEMINI_API_KEY || '').trim();
}

export function redactSecrets(message) {
  let out = String(message || '');
  const key = getServerGeminiKey();
  if (key) {
    out = out.split(key).join('[REDACTED]');
  }
  out = out.replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]');
  return out;
}

export function sanitizeModelPreference(raw) {
  const value = String(raw || 'auto').trim();
  if (!value || value === 'auto') return 'auto';
  return MODEL_ID_REGEX.test(value) ? value : 'auto';
}

export async function listAvailableModels() {
  const apiKey = getServerGeminiKey();
  if (!apiKey) {
    throw new Error('伺服器尚未設定 GEMINI_API_KEY 環境變數');
  }

  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
    method: 'GET',
    headers: {
      'x-goog-api-key': apiKey
    }
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    const rawMsg = errData?.error?.message || `HTTP ${res.status}`;
    throw new Error(`讀取可用模型失敗：${redactSecrets(rawMsg)}`);
  }

  const data = await res.json();
  const excludedPattern = /(embedding|imagen|veo|tts|aqa|audio|robotics|computer-use|learnlm)/i;
  const models = (data.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => ({
      id: String(m.name || '').replace(/^models\//, ''),
      displayName: String(m.displayName || m.name || '').replace(/^models\//, '')
    }))
    .filter((m) => m.id && MODEL_ID_REGEX.test(m.id) && !excludedPattern.test(m.id));

  return models;
}

async function resolveAutoCandidates() {
  const ordered = [];
  const pushUnique = (id) => {
    if (id && MODEL_ID_REGEX.test(id) && !ordered.includes(id)) {
      ordered.push(id);
    }
  };

  try {
    const available = await listAvailableModels();
    const availableIds = new Set(available.map((m) => m.id));
    for (const preferred of AUTO_MODEL_PRIORITY) {
      if (availableIds.has(preferred)) pushUnique(preferred);
    }
    for (const m of available) {
      if (/flash/i.test(m.id)) pushUnique(m.id);
    }
    for (const m of available) {
      pushUnique(m.id);
    }
  } catch (err) {
    console.error('[gemini] listAvailableModels fallback:', redactSecrets(err?.message || err));
  }

  for (const fallback of AUTO_MODEL_PRIORITY) {
    pushUnique(fallback);
  }
  return ordered.slice(0, 6);
}

export async function callGeminiGenerateContent(requestBody, modelPreference = 'auto') {
  const apiKey = getServerGeminiKey();
  if (!apiKey) {
    throw new Error('伺服器尚未設定 GEMINI_API_KEY 環境變數，請先於 Vercel Dashboard 新增');
  }

  const pref = sanitizeModelPreference(modelPreference);
  const candidates = pref === 'auto' ? await resolveAutoCandidates() : [pref];
  const errors = [];

  for (const modelId of candidates) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(requestBody)
    });

    if (res.ok) {
      const data = await res.json();
      return { data, usedModel: modelId };
    }

    const errJson = await res.json().catch(() => ({}));
    const rawMsg = errJson?.error?.message || `HTTP ${res.status}`;
    const safeMsg = redactSecrets(rawMsg);
    errors.push(`${modelId}: ${safeMsg}`);

    const canFallback = pref === 'auto' && [400, 403, 404, 429, 503].includes(res.status);
    if (!canFallback) {
      throw new Error(`Gemini API 錯誤 (${modelId}, ${res.status}): ${safeMsg}`);
    }
  }

  throw new Error(`自動模式嘗試所有候選模型皆失敗：${errors.slice(0, 3).join(' | ')}`);
}

export function extractGeminiJson(data) {
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text || typeof text !== 'string') {
    throw new Error('AI 未回傳有效內容');
  }
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}
