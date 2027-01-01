import { jsonResponse, verifySession } from '../_lib/auth.js';
import { listAvailableModels, redactSecrets } from '../_lib/gemini.js';

export async function GET(request) {
  try {
    const user = verifySession(request);
    if (!user) {
      return jsonResponse({ error: '請先使用授權的 Google 帳號登入' }, 401);
    }

    const models = await listAvailableModels(user.email);
    return jsonResponse({ models, keySource: models.keySource || 'shared_default' });
  } catch (err) {
    console.error('[api/ai/models] error:', redactSecrets(err?.message || err));
    return jsonResponse({ error: redactSecrets(err?.message || '讀取可用模型失敗') }, 500);
  }
}
