import { getAllowedEmails, getSessionSecret, jsonResponse, verifySession } from './_lib/auth.js';
import { hasAnyServerGeminiKey, resolveServerGeminiKey } from './_lib/gemini.js';

export async function GET(request) {
  try {
    const user = verifySession(request);
    const resolved = user ? resolveServerGeminiKey(user.email) : { apiKey: '', keySource: 'none' };
    return jsonResponse({
      backendMode: true,
      googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
      hasServerKey: Boolean(user ? resolved.apiKey : hasAnyServerGeminiKey()),
      userKeySource: user ? resolved.keySource : 'none',
      hasUserDedicatedKey: Boolean(user && resolved.keySource === 'user_dedicated'),
      hasSessionSecret: Boolean(getSessionSecret()),
      hasAllowedEmails: getAllowedEmails().length > 0,
      user
    });
  } catch (err) {
    console.error('[api/config] error:', err);
    return jsonResponse({ error: '讀取系統設定失敗' }, 500);
  }
}
