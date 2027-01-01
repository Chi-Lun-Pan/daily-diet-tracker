const AUTO_MODEL_PRIORITY = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-3.1-pro-preview',
  'gemini-3-pro-preview',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash'
];

const MODEL_ID_REGEX = /^[a-zA-Z0-9._-]{2,80}$/;

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function toEnvSlug(str) {
  return String(str || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function parseUserKeyMap() {
  const map = new Map();
  const raw = (process.env.GEMINI_USER_KEYS || '').trim();
  if (!raw) return map;

  // Format 1: JSON object {"user@gmail.com":"AIza..."}
  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          const email = normalizeEmail(k);
          const key = String(v || '').trim();
          if (email && key) map.set(email, key);
        }
        return map;
      }
    } catch {
      // Fall through to line/pair parsing
    }
  }

  // Format 2: newline or semicolon separated email=key pairs
  for (const entry of raw.split(/[\r\n;]+/)) {
    const idx = entry.indexOf('=');
    if (idx === -1) continue;
    const email = normalizeEmail(entry.slice(0, idx));
    const key = entry.slice(idx + 1).trim();
    if (email && key) map.set(email, key);
  }
  return map;
}

function getAllConfiguredServerKeys() {
  const keys = new Set();
  const shared = (process.env.GEMINI_API_KEY || '').trim();
  if (shared) keys.add(shared);

  for (const v of parseUserKeyMap().values()) {
    if (v) keys.add(v);
  }

  for (const [envName, envVal] of Object.entries(process.env)) {
    if (envName.startsWith('GEMINI_API_KEY_') && typeof envVal === 'string' && envVal.trim()) {
      keys.add(envVal.trim());
    }
  }
  return Array.from(keys);
}

export function hasAnyServerGeminiKey() {
  return getAllConfiguredServerKeys().length > 0;
}

export function resolveServerGeminiKey(userEmail = '') {
  const email = normalizeEmail(userEmail);
  if (email) {
    // 1. Explicit map in GEMINI_USER_KEYS
    const userMap = parseUserKeyMap();
    if (userMap.has(email)) {
      return { apiKey: userMap.get(email), keySource: 'user_dedicated' };
    }

    // 2. Per-user env var by full email slug: GEMINI_API_KEY_FINNY20036_GMAIL_COM
    const fullSlug = toEnvSlug(email);
    if (fullSlug) {
      const fullVal = (process.env[`GEMINI_API_KEY_${fullSlug}`] || '').trim();
      if (fullVal) return { apiKey: fullVal, keySource: 'user_dedicated' };
    }

    // 3. Per-user env var by email local-part slug: GEMINI_API_KEY_FINNY20036
    const localPart = email.split('@')[0] || '';
    const localSlug = toEnvSlug(localPart);
    if (localSlug) {
      const localVal = (process.env[`GEMINI_API_KEY_${localSlug}`] || '').trim();
      if (localVal) return { apiKey: localVal, keySource: 'user_dedicated' };
    }
  }

  // 4. Shared default key fallback
  const shared = (process.env.GEMINI_API_KEY || '').trim();
  if (shared) {
    return { apiKey: shared, keySource: 'shared_default' };
  }

  return { apiKey: '', keySource: 'none' };
}

export function getServerGeminiKey(userEmail = '') {
  return resolveServerGeminiKey(userEmail).apiKey;
}

export function redactSecrets(message) {
  let out = String(message || '');
  for (const key of getAllConfiguredServerKeys()) {
    if (key) {
      out = out.split(key).join('[REDACTED]');
    }
  }
  out = out.replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]');
  return out;
}

export function sanitizeModelPreference(raw) {
  const value = String(raw || 'auto').trim();
  if (!value || value === 'auto') return 'auto';
  return MODEL_ID_REGEX.test(value) ? value : 'auto';
}

export async function listAvailableModels(userEmail = '') {
  const { apiKey, keySource } = resolveServerGeminiKey(userEmail);
  if (!apiKey) {
    throw new Error('伺服器尚未設定此帳號對應的 GEMINI_API_KEY 環境變數');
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

  models.keySource = keySource;
  return models;
}

async function resolveAutoCandidates(userEmail = '') {
  const ordered = [];
  const pushUnique = (id) => {
    if (id && MODEL_ID_REGEX.test(id) && !ordered.includes(id)) {
      ordered.push(id);
    }
  };

  try {
    const available = await listAvailableModels(userEmail);
    const availableIds = new Set(available.map((m) => m.id));
    // 1. Newest flagship / Pro-first curated priority (Neon -> Carbon -> Gemini 3/2.5 Pro -> Flash)
    for (const preferred of AUTO_MODEL_PRIORITY) {
      if (availableIds.has(preferred)) pushUnique(preferred);
    }
    // 2. Any other newer Gemini 4 / Neon / Carbon / Gemini 3 models available on this user's plan
    for (const m of available) {
      if (/(neon|carbon|hydrogen|gemini-4|gemini-3)/i.test(m.id)) pushUnique(m.id);
    }
    // 3. Any other Pro models available on this user's plan
    for (const m of available) {
      if (/pro/i.test(m.id)) pushUnique(m.id);
    }
    // 4. Flash models as fast fallback if flagship/Pro hits quota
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
  return ordered.slice(0, 10);
}

export async function callGeminiGenerateContent(requestBody, modelPreference = 'auto', userEmail = '') {
  const { apiKey, keySource } = resolveServerGeminiKey(userEmail);
  if (!apiKey) {
    throw new Error('伺服器尚未設定此帳號對應的 GEMINI_API_KEY 環境變數，請先於 Vercel Dashboard 新增');
  }

  const pref = sanitizeModelPreference(modelPreference);
  const candidates = pref === 'auto' ? await resolveAutoCandidates(userEmail) : [pref];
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
      return { data, usedModel: modelId, keySource };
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
  const candidate = data?.candidates?.[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  // Skip thinking parts (thought: true) returned by Gemini 2.5 / 3 / 4 reasoning models
  const textParts = parts
    .filter((p) => !p?.thought && typeof p?.text === 'string' && p.text.trim())
    .map((p) => p.text.trim());
  const fallbackParts = textParts.length > 0
    ? textParts
    : parts.filter((p) => typeof p?.text === 'string' && p.text.trim()).map((p) => p.text.trim());

  const rawText = fallbackParts.join('\n').trim();
  if (!rawText) {
    const reason = candidate?.finishReason ? `（原因：${candidate.finishReason}）` : '';
    throw new Error(`AI 未回傳有效內容${reason}`);
  }

  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('AI 回傳格式無法解析，請再試一次');
  }
}
