import { createHash } from 'node:crypto';

const FLAGSHIP_PRIORITY = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.1-pro-preview',
  'gemini-3-pro-preview'
];

const FAST_LATEST_PRIORITY = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash'
];

const DEPRECATED_NEW_USER_MODELS = new Set([
  'gemini-2.5-pro',
  'gemini-2.5-flash'
]);

const AUTO_MODEL_PRIORITY = [...FLAGSHIP_PRIORITY, ...FAST_LATEST_PRIORITY];
const MODEL_ID_REGEX = /^[a-zA-Z0-9._-]{2,80}$/;

const MODELS_LIST_TTL_MS = 15 * 60 * 1000; // 15 min
const WORKING_MODEL_TTL_MS = 30 * 60 * 1000; // 30 min
const HARD_FAILURE_COOLDOWN_MS = 30 * 60 * 1000; // 30 min (limit: 0 / deprecated / 404)
const SOFT_FAILURE_COOLDOWN_MS = 60 * 1000; // 60 sec (temporary 429 RPM / 503 / timeout)

// Warm-instance per-key caches (keyed by short SHA-256 hash of apiKey, never raw key)
const modelsListCache = new Map(); // keyId -> { models, expiresAt }
const lastWorkingModelCache = new Map(); // keyId -> { modelId, expiresAt }
const modelCooldownCache = new Map(); // `${keyId}:${modelId}` -> expiresAt

function getKeyCacheId(apiKey) {
  return createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 16);
}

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
    const userMap = parseUserKeyMap();
    if (userMap.has(email)) {
      return { apiKey: userMap.get(email), keySource: 'user_dedicated' };
    }

    const fullSlug = toEnvSlug(email);
    if (fullSlug) {
      const fullVal = (process.env[`GEMINI_API_KEY_${fullSlug}`] || '').trim();
      if (fullVal) return { apiKey: fullVal, keySource: 'user_dedicated' };
    }

    const localPart = email.split('@')[0] || '';
    const localSlug = toEnvSlug(localPart);
    if (localSlug) {
      const localVal = (process.env[`GEMINI_API_KEY_${localSlug}`] || '').trim();
      if (localVal) return { apiKey: localVal, keySource: 'user_dedicated' };
    }
  }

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

function isModelInCooldown(keyId, modelId) {
  const exp = modelCooldownCache.get(`${keyId}:${modelId}`);
  if (!exp) return false;
  if (Date.now() >= exp) {
    modelCooldownCache.delete(`${keyId}:${modelId}`);
    return false;
  }
  return true;
}

function markModelCooldown(keyId, modelId, status, rawMsg = '') {
  const isHard =
    status === 404 ||
    status === 403 ||
    /limit:\s*0|no longer available|not found|not supported/i.test(rawMsg);
  const ttl = isHard ? HARD_FAILURE_COOLDOWN_MS : SOFT_FAILURE_COOLDOWN_MS;
  modelCooldownCache.set(`${keyId}:${modelId}`, Date.now() + ttl);

  const cachedWorking = lastWorkingModelCache.get(keyId);
  if (cachedWorking && cachedWorking.modelId === modelId) {
    lastWorkingModelCache.delete(keyId);
  }
}

export async function listAvailableModels(userEmail = '', { forceRefresh = false } = {}) {
  const { apiKey, keySource } = resolveServerGeminiKey(userEmail);
  if (!apiKey) {
    throw new Error('伺服器尚未設定此帳號對應的 GEMINI_API_KEY 環境變數');
  }

  const keyId = getKeyCacheId(apiKey);
  if (!forceRefresh) {
    const cached = modelsListCache.get(keyId);
    if (cached && Date.now() < cached.expiresAt) {
      const cloned = cached.models.slice();
      cloned.keySource = keySource;
      return cloned;
    }
  }

  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
    method: 'GET',
    headers: { 'x-goog-api-key': apiKey },
    signal: AbortSignal.timeout(6000)
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    const rawMsg = errData?.error?.message || `HTTP ${res.status}`;
    throw new Error(`讀取可用模型失敗：${redactSecrets(rawMsg)}`);
  }

  const data = await res.json();
  const excludedPattern = /(embedding|imagen|veo|tts|aqa|audio|robotics|computer-use|learnlm|gemma|med)/i;
  const models = (data.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => ({
      id: String(m.name || '').replace(/^models\//, ''),
      displayName: String(m.displayName || m.name || '').replace(/^models\//, '')
    }))
    .filter((m) => m.id && MODEL_ID_REGEX.test(m.id) && !excludedPattern.test(m.id));

  modelsListCache.set(keyId, { models, expiresAt: Date.now() + MODELS_LIST_TTL_MS });
  const result = models.slice();
  result.keySource = keySource;
  return result;
}

function compareNewerModelDesc(a, b) {
  const ver = (id) => {
    const m = id.match(/gemini-(\d+(?:\.\d+)?)/i);
    return m ? parseFloat(m[1]) : 0;
  };
  const diff = ver(b) - ver(a);
  if (diff !== 0) return diff;
  // Prefer non-lite before lite at the same version
  const aLite = /lite/i.test(a) ? 1 : 0;
  const bLite = /lite/i.test(b) ? 1 : 0;
  if (aLite !== bLite) return aLite - bLite;
  return b.localeCompare(a);
}

async function resolveAutoCandidates(userEmail = '', apiKey = '') {
  const keyId = getKeyCacheId(apiKey);
  const ordered = [];
  const pushUnique = (id) => {
    if (
      id &&
      MODEL_ID_REGEX.test(id) &&
      !DEPRECATED_NEW_USER_MODELS.has(id) &&
      !ordered.includes(id) &&
      !isModelInCooldown(keyId, id)
    ) {
      ordered.push(id);
    }
  };

  // Fast path: if we already have a verified working model for this key, hit it #1 with zero /models call
  const cachedWorking = lastWorkingModelCache.get(keyId);
  const hasWarmWinner = cachedWorking && Date.now() < cachedWorking.expiresAt && !isModelInCooldown(keyId, cachedWorking.modelId);
  if (hasWarmWinner) {
    pushUnique(cachedWorking.modelId);
    for (const fallback of FAST_LATEST_PRIORITY) pushUnique(fallback);
    return ordered.slice(0, 6);
  }

  let availableIds = [];
  try {
    const available = await listAvailableModels(userEmail);
    availableIds = available.map((m) => m.id).filter((id) => !DEPRECATED_NEW_USER_MODELS.has(id));
  } catch (err) {
    console.error('[gemini] listAvailableModels fallback:', redactSecrets(err?.message || err));
  }

  const availSet = new Set(availableIds);

  if (availSet.size > 0) {
    // 1. Try at most 1 newest flagship/Pro model first (fails in ~0.3s if Free Tier limit:0, succeeds immediately on Paid)
    for (const p of FLAGSHIP_PRIORITY) {
      if (availSet.has(p) && !isModelInCooldown(keyId, p)) {
        pushUnique(p);
        break;
      }
    }
    // 2. Curated newest fast & lite models (Hydrogen, 3.8-flash, 3.5-flash, 3.5-flash-lite, 2.5-flash-lite)
    for (const f of FAST_LATEST_PRIORITY) {
      if (availSet.has(f)) pushUnique(f);
    }
    // 3. All discovered flash / hydrogen / lite models sorted newest version first
    const discoveredFast = availableIds
      .filter((id) => /(hydrogen|flash|lite)/i.test(id))
      .sort(compareNewerModelDesc);
    for (const id of discoveredFast) pushUnique(id);

    // 4. Remaining flagship/Pro models as backup
    for (const id of availableIds.filter((x) => /(neon|carbon|pro)/i.test(x)).sort(compareNewerModelDesc)) {
      pushUnique(id);
    }
  } else {
    for (const id of AUTO_MODEL_PRIORITY) pushUnique(id);
  }

  if (ordered.length === 0) {
    return ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'];
  }
  return ordered.slice(0, 8);
}

function buildModelRequestBody(requestBody, modelId, thinkingMode = 'auto') {
  if (thinkingMode === 'none') return requestBody;
  if (requestBody?.generationConfig?.thinkingConfig) return requestBody;

  // Gemini 3.x & 4.x models use thinkingLevel ('minimal' / 'low'); Gemini 2.5 uses thinkingBudget
  const isGen3Or4 = /(gemini-3|gemini-4)/i.test(modelId);
  const isGen25 = /gemini-2\.5/i.test(modelId);
  const isProOrFlagship = /(pro|neon|carbon)/i.test(modelId);

  if (isGen3Or4) {
    const level = thinkingMode === 'low' || isProOrFlagship ? 'low' : 'minimal';
    return {
      ...requestBody,
      generationConfig: {
        ...(requestBody.generationConfig || {}),
        thinkingConfig: { thinkingLevel: level }
      }
    };
  }

  if (isGen25) {
    return {
      ...requestBody,
      generationConfig: {
        ...(requestBody.generationConfig || {}),
        thinkingConfig: { thinkingBudget: isProOrFlagship ? 256 : 0 }
      }
    };
  }

  return requestBody;
}

export async function callGeminiGenerateContent(requestBody, modelPreference = 'auto', userEmail = '') {
  const { apiKey, keySource } = resolveServerGeminiKey(userEmail);
  if (!apiKey) {
    throw new Error('伺服器尚未設定此帳號對應的 GEMINI_API_KEY 環境變數，請先於 Vercel Dashboard 新增');
  }

  const keyId = getKeyCacheId(apiKey);
  const pref = sanitizeModelPreference(modelPreference);
  const candidates = pref === 'auto' ? await resolveAutoCandidates(userEmail, apiKey) : [pref];
  const errors = [];

  for (const modelId of candidates) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    const isLite = /lite/i.test(modelId);
    const timeoutMs = isLite ? 22000 : 28000;

    const sendOnce = async (thinkingMode) => {
      const payload = buildModelRequestBody(requestBody, modelId, thinkingMode);
      return fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      });
    };

    try {
      let res = await sendOnce('auto');

      // If a model rejects thinkingLevel/thinkingConfig with HTTP 400, gracefully step down thinkingMode
      if (res.status === 400) {
        const errJson = await res.json().catch(() => ({}));
        const msg400 = errJson?.error?.message || '';
        if (/thinking/i.test(msg400)) {
          if (/minimal/i.test(msg400)) {
            res = await sendOnce('low');
          }
          if (res.status === 400) {
            res = await sendOnce('none');
          }
        } else {
          const safeMsg = redactSecrets(msg400 || 'HTTP 400');
          errors.push(`${modelId}: ${safeMsg}`);
          markModelCooldown(keyId, modelId, 400, msg400);
          if (pref !== 'auto') throw new Error(`Gemini API 錯誤 (${modelId}, 400): ${safeMsg}`);
          continue;
        }
      }

      if (res.ok) {
        const data = await res.json();
        if (pref === 'auto') {
          lastWorkingModelCache.set(keyId, { modelId, expiresAt: Date.now() + WORKING_MODEL_TTL_MS });
        }
        return { data, usedModel: modelId, keySource };
      }

      const errJson = await res.json().catch(() => ({}));
      const rawMsg = errJson?.error?.message || `HTTP ${res.status}`;
      const safeMsg = redactSecrets(rawMsg);
      errors.push(`${modelId}: ${safeMsg}`);
      markModelCooldown(keyId, modelId, res.status, rawMsg);

      const canFallback = pref === 'auto' && [400, 403, 404, 429, 500, 503, 504].includes(res.status);
      if (!canFallback) {
        throw new Error(`Gemini API 錯誤 (${modelId}, ${res.status}): ${safeMsg}`);
      }
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      const safeMsg = isTimeout ? `逾時（超過 ${Math.round(timeoutMs / 1000)} 秒）` : redactSecrets(err?.message || '連線錯誤');
      errors.push(`${modelId}: ${safeMsg}`);
      markModelCooldown(keyId, modelId, isTimeout ? 504 : 500, safeMsg);
      if (pref !== 'auto') {
        throw new Error(`Gemini API 連線失敗 (${modelId}): ${safeMsg}`);
      }
    }
  }

  throw new Error(`自動模式嘗試候選模型皆失敗：${errors.slice(0, 3).join(' | ')}`);
}

export function extractGeminiJson(data) {
  const candidate = data?.candidates?.[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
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
