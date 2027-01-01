import { createHash } from 'node:crypto';

const FLAGSHIP_PRIORITY = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.1-pro-preview',
  'gemini-3-pro-preview'
];

// Ordered by observed production reliability & speed (Google recommends gemini-3.5-flash-lite for free/fast tier;
// gemini-4-hydrogen & gemini-3.8-flash frequently stall/503 under high demand)
const FAST_LATEST_PRIORITY = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-3-flash-preview',
  'gemini-3-flash',
  'gemini-2.0-flash'
];

const DEPRECATED_NEW_USER_MODELS = new Set([
  'gemini-2.5-pro',
  'gemini-2.5-flash'
]);

const MODEL_ID_REGEX = /^[a-zA-Z0-9._-]{2,80}$/;

const MODELS_LIST_TTL_MS = 15 * 60 * 1000;
const WORKING_MODEL_TTL_MS = 30 * 60 * 1000;
const KEY_TIER_TTL_MS = 60 * 60 * 1000;
const HARD_FAILURE_COOLDOWN_MS = 30 * 60 * 1000;
const SOFT_FAILURE_COOLDOWN_MS = 90 * 1000;
const HEDGE_DELAY_MS = 5500; // If model #1 hasn't replied in 5.5s, race model #2 in parallel!

const modelsListCache = new Map();
const lastWorkingModelCache = new Map();
const keyTierCache = new Map();
const modelCooldownCache = new Map();

function getKeyCacheId(apiKey) {
  return createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 16);
}

function isFlagshipPaidModel(modelId) {
  return /(neon|carbon|-pro\b|-pro-)/i.test(String(modelId || ''));
}

function isFreeTierZeroQuotaError(status, rawMsg = '') {
  return status === 429 && /free_tier|limit:\s*0/i.test(String(rawMsg || ''));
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
    } catch {}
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

function getEffectiveKeyTier(keyId, knownKeyTier = '', forceTierProbe = false) {
  if (forceTierProbe) {
    keyTierCache.delete(keyId);
    for (const p of FLAGSHIP_PRIORITY) {
      modelCooldownCache.delete(`${keyId}:${p}`);
    }
    return 'unknown';
  }
  const cached = keyTierCache.get(keyId);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.tier;
  }
  if (knownKeyTier === 'free' || knownKeyTier === 'paid') {
    keyTierCache.set(keyId, { tier: knownKeyTier, expiresAt: Date.now() + KEY_TIER_TTL_MS });
    return knownKeyTier;
  }
  return 'unknown';
}

function markKeyAsFreeTier(keyId) {
  keyTierCache.set(keyId, { tier: 'free', expiresAt: Date.now() + KEY_TIER_TTL_MS });
  const exp = Date.now() + HARD_FAILURE_COOLDOWN_MS;
  for (const p of FLAGSHIP_PRIORITY) {
    modelCooldownCache.set(`${keyId}:${p}`, exp);
  }
}

function markKeyAsPaidTier(keyId) {
  keyTierCache.set(keyId, { tier: 'paid', expiresAt: Date.now() + KEY_TIER_TTL_MS });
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
  if (isFlagshipPaidModel(modelId) && isFreeTierZeroQuotaError(status, rawMsg)) {
    markKeyAsFreeTier(keyId);
  }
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
    signal: AbortSignal.timeout(5000)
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

async function resolveAutoCandidates(
  userEmail = '',
  apiKey = '',
  { knownKeyTier = '', knownWorkingModel = '', forceTierProbe = false } = {}
) {
  const keyId = getKeyCacheId(apiKey);
  const tier = getEffectiveKeyTier(keyId, knownKeyTier, forceTierProbe);
  const skipPaidModels = tier === 'free';

  const ordered = [];
  const pushUnique = (id) => {
    if (
      !id ||
      !MODEL_ID_REGEX.test(id) ||
      DEPRECATED_NEW_USER_MODELS.has(id) ||
      ordered.includes(id) ||
      isModelInCooldown(keyId, id)
    ) {
      return;
    }
    if (skipPaidModels && isFlagshipPaidModel(id)) return;
    ordered.push(id);
  };

  // Fast path #1: warm server cache OR client-remembered working model -> ZERO /models HTTP round-trip!
  const cachedWorking = lastWorkingModelCache.get(keyId);
  const warmId = cachedWorking && Date.now() < cachedWorking.expiresAt ? cachedWorking.modelId : '';
  const clientHintId =
    !forceTierProbe &&
    knownWorkingModel &&
    MODEL_ID_REGEX.test(knownWorkingModel) &&
    !DEPRECATED_NEW_USER_MODELS.has(knownWorkingModel)
      ? knownWorkingModel
      : '';

  if (!forceTierProbe && (warmId || clientHintId)) {
    if (warmId) pushUnique(warmId);
    if (clientHintId) pushUnique(clientHintId);
    for (const f of FAST_LATEST_PRIORITY) pushUnique(f);
    if (ordered.length > 0) return ordered.slice(0, 6);
  }

  // Fast path #2: when known to be Free Tier, skip /models lookup & paid probes completely!
  if (skipPaidModels && !forceTierProbe) {
    for (const f of FAST_LATEST_PRIORITY) pushUnique(f);
    if (ordered.length > 0) return ordered.slice(0, 6);
  }

  // Discovery path (first-ever call or manual test): check /v1beta/models once (cached 15 min)
  let availableIds = [];
  try {
    const available = await listAvailableModels(userEmail, { forceRefresh: forceTierProbe });
    availableIds = available.map((m) => m.id).filter((id) => !DEPRECATED_NEW_USER_MODELS.has(id));
  } catch (err) {
    console.error('[gemini] listAvailableModels fallback:', redactSecrets(err?.message || err));
  }

  const availSet = new Set(availableIds);
  if (availSet.size > 0) {
    if (!skipPaidModels) {
      const maxFlagship = tier === 'paid' ? 2 : 1;
      let added = 0;
      for (const p of FLAGSHIP_PRIORITY) {
        if (availSet.has(p) && !isModelInCooldown(keyId, p)) {
          pushUnique(p);
          added++;
          if (added >= maxFlagship) break;
        }
      }
    }
    for (const f of FAST_LATEST_PRIORITY) {
      if (availSet.has(f)) pushUnique(f);
    }
    for (const id of availableIds.filter((x) => /(flash|lite|hydrogen)/i.test(x))) {
      pushUnique(id);
    }
  } else {
    if (!skipPaidModels) pushUnique(FLAGSHIP_PRIORITY[0]);
    for (const id of FAST_LATEST_PRIORITY) pushUnique(id);
  }

  if (ordered.length === 0) {
    return ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash-lite'];
  }
  return ordered.slice(0, 6);
}

function buildModelRequestBody(requestBody, modelId, thinkingMode = 'auto') {
  if (thinkingMode === 'none') return requestBody;
  if (requestBody?.generationConfig?.thinkingConfig) return requestBody;

  const isGen3Or4 = /(gemini-3|gemini-4)/i.test(modelId);
  const isGen25 = /gemini-2\.5/i.test(modelId);
  const isProOrFlagship = isFlagshipPaidModel(modelId);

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

async function attemptSingleModel({ apiKey, keyId, modelId, requestBody, pref, externalSignal }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
  const timeoutMs = isFlagshipPaidModel(modelId) ? 16000 : 12000;
  const startedAt = Date.now();

  const sendOnce = async (thinkingMode) => {
    const payload = buildModelRequestBody(requestBody, modelId, thinkingMode);
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([timeoutSig, externalSignal])
      : timeoutSig;
    return fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(payload),
      signal
    });
  };

  try {
    let res = await sendOnce('auto');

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
        markModelCooldown(keyId, modelId, 400, msg400);
        return { ok: false, modelId, status: 400, error: safeMsg, elapsedMs: Date.now() - startedAt, retryable: pref === 'auto' };
      }
    }

    if (res.ok) {
      const data = await res.json();
      if (isFlagshipPaidModel(modelId)) {
        markKeyAsPaidTier(keyId);
      }
      if (pref === 'auto') {
        lastWorkingModelCache.set(keyId, { modelId, expiresAt: Date.now() + WORKING_MODEL_TTL_MS });
      }
      return { ok: true, modelId, data, elapsedMs: Date.now() - startedAt };
    }

    const errJson = await res.json().catch(() => ({}));
    const rawMsg = errJson?.error?.message || `HTTP ${res.status}`;
    const safeMsg = redactSecrets(rawMsg);
    markModelCooldown(keyId, modelId, res.status, rawMsg);
    const retryable = pref === 'auto' && [400, 403, 404, 429, 500, 503, 504].includes(res.status);
    return { ok: false, modelId, status: res.status, error: safeMsg, elapsedMs: Date.now() - startedAt, retryable };
  } catch (err) {
    if (externalSignal?.aborted) {
      return { ok: false, modelId, status: 499, error: 'cancelled_by_winner', elapsedMs: Date.now() - startedAt, retryable: true };
    }
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    const safeMsg = isTimeout ? `逾時（超過 ${Math.round(timeoutMs / 1000)} 秒）` : redactSecrets(err?.message || '連線錯誤');
    markModelCooldown(keyId, modelId, isTimeout ? 504 : 500, safeMsg);
    return { ok: false, modelId, status: isTimeout ? 504 : 500, error: safeMsg, elapsedMs: Date.now() - startedAt, retryable: pref === 'auto' };
  }
}

export async function callGeminiGenerateContent(requestBody, modelPreference = 'auto', userEmail = '', options = {}) {
  const { knownKeyTier = '', knownWorkingModel = '', forceTierProbe = false } = options || {};
  const { apiKey, keySource } = resolveServerGeminiKey(userEmail);
  if (!apiKey) {
    throw new Error('伺服器尚未設定此帳號對應的 GEMINI_API_KEY 環境變數，請先於 Vercel Dashboard 新增');
  }

  const keyId = getKeyCacheId(apiKey);
  const pref = sanitizeModelPreference(modelPreference);
  const candidates = pref === 'auto'
    ? await resolveAutoCandidates(userEmail, apiKey, { knownKeyTier, knownWorkingModel, forceTierProbe })
    : [pref];

  const totalStart = Date.now();
  const attempts = [];
  const errors = [];

  // In auto mode, if candidate[0] is slow (>5.5s) and candidate[1] is a fast non-paid model, run a hedged race!
  let i = 0;
  while (i < candidates.length) {
    const modelId = candidates[i];
    if (pref === 'auto' && keyTierCache.get(keyId)?.tier === 'free' && isFlagshipPaidModel(modelId)) {
      i++;
      continue;
    }

    // Check if we can hedge with the next fast candidate (only when current is NOT a fast-fail paid probe on unknown tier)
    const nextModelId =
      pref === 'auto' && i + 1 < candidates.length && !isFlagshipPaidModel(candidates[i + 1])
        ? candidates[i + 1]
        : null;

    if (nextModelId && !isFlagshipPaidModel(modelId)) {
      const ctrlA = new AbortController();
      const ctrlB = new AbortController();
      const pA = attemptSingleModel({ apiKey, keyId, modelId, requestBody, pref, externalSignal: ctrlA.signal });

      let hedgeTimer = null;
      const raceGate = new Promise((resolve) => {
        hedgeTimer = setTimeout(() => resolve({ hedgeTrigger: true }), HEDGE_DELAY_MS);
      });

      const firstOutcome = await Promise.race([pA, raceGate]);
      clearTimeout(hedgeTimer);

      if (!firstOutcome.hedgeTrigger) {
        if (firstOutcome.ok) {
          attempts.push(`${firstOutcome.modelId}:ok(${firstOutcome.elapsedMs}ms)`);
          const detectedTier = keyTierCache.get(keyId)?.tier || 'free';
          console.log(`[gemini] ok model=${firstOutcome.modelId} total=${Date.now() - totalStart}ms tier=${detectedTier} attempts=${attempts.join(',')}`);
          return { data: firstOutcome.data, usedModel: firstOutcome.modelId, keySource, keyTier: detectedTier };
        }
        attempts.push(`${firstOutcome.modelId}:err${firstOutcome.status}(${firstOutcome.elapsedMs}ms)`);
        errors.push(`${firstOutcome.modelId}: ${firstOutcome.error}`);
        i++;
        continue;
      }

      // Candidate A is taking > 5.5s -> launch Candidate B concurrently and take the first winner!
      const pB = attemptSingleModel({ apiKey, keyId, modelId: nextModelId, requestBody, pref, externalSignal: ctrlB.signal });
      const winner = await new Promise((resolve) => {
        let settled = false;
        let failedCount = 0;
        const failResults = [];
        const onDone = (res, otherCtrl) => {
          if (settled) return;
          if (res.ok) {
            settled = true;
            try { otherCtrl.abort(); } catch {}
            resolve({ ok: true, res });
          } else {
            failResults.push(res);
            failedCount++;
            if (failedCount >= 2) {
              settled = true;
              resolve({ ok: false, failResults });
            }
          }
        };
        pA.then((r) => onDone(r, ctrlB));
        pB.then((r) => onDone(r, ctrlA));
      });

      if (winner.ok) {
        const w = winner.res;
        attempts.push(`${w.modelId}:ok-hedged(${w.elapsedMs}ms)`);
        const detectedTier = keyTierCache.get(keyId)?.tier || 'free';
        console.log(`[gemini] ok-hedged model=${w.modelId} total=${Date.now() - totalStart}ms tier=${detectedTier} attempts=${attempts.join(',')}`);
        return { data: w.data, usedModel: w.modelId, keySource, keyTier: detectedTier };
      }

      for (const fr of winner.failResults) {
        attempts.push(`${fr.modelId}:err${fr.status}(${fr.elapsedMs}ms)`);
        errors.push(`${fr.modelId}: ${fr.error}`);
      }
      i += 2;
      continue;
    }

    const res = await attemptSingleModel({ apiKey, keyId, modelId, requestBody, pref });
    if (res.ok) {
      attempts.push(`${res.modelId}:ok(${res.elapsedMs}ms)`);
      const detectedTier = keyTierCache.get(keyId)?.tier || (isFlagshipPaidModel(res.modelId) ? 'paid' : 'free');
      console.log(`[gemini] ok model=${res.modelId} total=${Date.now() - totalStart}ms tier=${detectedTier} attempts=${attempts.join(',')}`);
      return { data: res.data, usedModel: res.modelId, keySource, keyTier: detectedTier };
    }

    attempts.push(`${res.modelId}:err${res.status}(${res.elapsedMs}ms)`);
    errors.push(`${res.modelId}: ${res.error}`);
    if (!res.retryable) {
      throw new Error(`Gemini API 錯誤 (${res.modelId}, ${res.status}): ${res.error}`);
    }
    i++;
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
