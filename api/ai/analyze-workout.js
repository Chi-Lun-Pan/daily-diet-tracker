import { checkRateLimit, jsonResponse, verifySameOrigin, verifySession } from '../_lib/auth.js';
import { callGeminiGenerateContent, extractGeminiJson, redactSecrets } from '../_lib/gemini.js';

export async function POST(request) {
  try {
    if (!verifySameOrigin(request)) {
      return jsonResponse({ error: '跨站來源不被允許' }, 403);
    }

    const user = verifySession(request);
    if (!user) {
      return jsonResponse({ error: '請先使用授權的 Google 帳號登入' }, 401);
    }

    const rate = checkRateLimit(user.email);
    if (!rate.allowed) {
      return jsonResponse(
        { error: `AI 呼叫過於頻繁，請於 ${rate.retryAfterSec} 秒後再試` },
        429,
        { 'Retry-After': String(rate.retryAfterSec) }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body.exerciseType !== 'string' || !body.exerciseType.trim()) {
      return jsonResponse({ error: '請填寫運動項目' }, 400);
    }

    const exerciseType = body.exerciseType.trim().slice(0, 80);
    const durationMin = Math.max(0, Math.min(1440, Number(body.durationMin) || 0));
    const steps = Math.max(0, Math.min(200000, Math.round(Number(body.steps) || 0)));
    const distanceKm = body.distanceKm !== '' && body.distanceKm !== null && body.distanceKm !== undefined
      ? Math.max(0, Math.min(500, Number(body.distanceKm) || 0))
      : '';
    const intensity = ['輕鬆', '中等', '高強度'].includes(body.intensity) ? body.intensity : '中等';
    const userWeightKg = Math.max(20, Math.min(300, Number(body.userWeightKg) || 65));
    const remark = typeof body.remark === 'string' ? body.remark.trim().slice(0, 200) : '';
    const modelPref = typeof body.model === 'string' ? body.model : 'auto';
    const knownKeyTier = body.knownKeyTier === 'free' || body.knownKeyTier === 'paid' ? body.knownKeyTier : '';
    const knownWorkingModel = typeof body.knownWorkingModel === 'string' ? body.knownWorkingModel.trim().slice(0, 80) : '';

    const promptText = `你是一位專業的運動生理與體能教練。請根據以下運動紀錄，精準估算本次運動消耗的熱量（kcal）：
- 運動項目：${exerciseType}
- 時長：${durationMin} 分鐘
- 步數：${steps} 步
- 距離：${distanceKm !== '' ? distanceKm + ' 公里' : '未提供'}
- 運動強度：${intensity}
- 使用者體重參考：約 ${userWeightKg} 公斤
- 備註補充：${remark || '無'}

請嚴格遵守以下 JSON 格式回覆（不要加 markdown 標記或任何多餘文字）：
{
  "caloriesBurned": 整數預估消耗熱量kcal,
  "remark": "簡短估算依據與運動表現點評（繁體中文，45字內）"
}`;

    const requestBody = {
      contents: [{ parts: [{ text: promptText }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2
      }
    };

    const { data, usedModel, keySource, keyTier } = await callGeminiGenerateContent(requestBody, modelPref, user.email, { knownKeyTier, knownWorkingModel });
    const parsed = extractGeminiJson(data);

    return jsonResponse({
      caloriesBurned: Math.max(0, Math.round(Number(parsed.caloriesBurned) || 0)),
      remark: String(parsed.remark || '').slice(0, 200),
      usedModel,
      keySource,
      keyTier
    });
  } catch (err) {
    console.error('[api/ai/analyze-workout] error:', redactSecrets(err?.message || err));
    return jsonResponse({ error: redactSecrets(err?.message || 'AI 運動消耗估算失敗') }, 500);
  }
}
