import {
  buildSessionCookieHeader,
  createSessionToken,
  jsonResponse,
  verifyGoogleIdToken,
  verifySameOrigin
} from '../_lib/auth.js';

export async function POST(request) {
  try {
    if (!verifySameOrigin(request)) {
      return jsonResponse({ error: '跨站來源不被允許' }, 403);
    }

    const body = await request.json().catch(() => null);
    const credential = body && typeof body.credential === 'string' ? body.credential.trim() : '';
    if (!credential) {
      return jsonResponse({ error: '缺少 Google 登入憑證' }, 400);
    }

    const verified = await verifyGoogleIdToken(credential);
    if (!verified.ok) {
      return jsonResponse({ error: verified.error }, verified.status || 401);
    }

    const token = createSessionToken(verified.user);
    const cookieHeader = buildSessionCookieHeader(request, token);
    return jsonResponse({ ok: true, user: verified.user }, 200, {
      'Set-Cookie': cookieHeader
    });
  } catch (err) {
    console.error('[api/auth/google] error:', err);
    return jsonResponse({ error: err?.message || 'Google 登入驗證過程發生錯誤' }, 500);
  }
}
