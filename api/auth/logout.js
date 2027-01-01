import { buildClearCookieHeader, jsonResponse, verifySameOrigin } from '../_lib/auth.js';

export async function POST(request) {
  try {
    if (!verifySameOrigin(request)) {
      return jsonResponse({ error: '跨站來源不被允許' }, 403);
    }
    return jsonResponse({ ok: true }, 200, {
      'Set-Cookie': buildClearCookieHeader(request)
    });
  } catch (err) {
    console.error('[api/auth/logout] error:', err);
    return jsonResponse({ error: '登出失敗' }, 500);
  }
}
