import { jsonResponse, verifySameOrigin, verifySession } from '../_lib/auth.js';
import { callGeminiGenerateContent, redactSecrets } from '../_lib/gemini.js';

export async function POST(request) {
  try {
    if (!verifySameOrigin(request)) {
      return jsonResponse({ error: '跨站來源不被允許' }, 403);
    }

    const user = verifySession(request);
    if (!user) {
      return jsonResponse({ error: '請先使用授權的 Google 帳號登入' }, 401);
    }

    const body = await request.json().catch(() => ({}));
    const modelPref = typeof body?.model === 'string' ? body.model : 'auto';

    const requestBody = {
      contents: [{ parts: [{ text: 'Reply with OK' }] }],
      generationConfig: { maxOutputTokens: 16 }
    };

    // Always force a fresh tier probe on manual test so upgrading Free -> Paid is detected immediately
    const { usedModel, keySource, keyTier } = await callGeminiGenerateContent(requestBody, modelPref, user.email, { forceTierProbe: true });
    return jsonResponse({ ok: true, usedModel, keySource, keyTier });
  } catch (err) {
    console.error('[api/ai/test] error:', redactSecrets(err?.message || err));
    return jsonResponse({ error: redactSecrets(err?.message || '後端 AI 連線測試失敗') }, 500);
  }
}
