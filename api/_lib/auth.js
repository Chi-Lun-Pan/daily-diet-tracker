import { createHmac, timingSafeEqual } from 'node:crypto';

export const COOKIE_NAME = 'diet_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const RATE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const RATE_MAX_REQUESTS = 40;

const userRequestWindows = new Map();

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

export function getAllowedEmails() {
  const raw = process.env.ALLOWED_EMAILS || '';
  return raw
    .split(/[\s,;]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function isEmailAllowed(email) {
  if (!email || typeof email !== 'string') return false;
  const allowed = getAllowedEmails();
  if (allowed.length === 0) return false; // Fail-closed when allowlist is not configured
  return allowed.includes(email.trim().toLowerCase());
}

export function getSessionSecret() {
  const secret = (process.env.SESSION_SECRET || '').trim();
  return secret.length >= 16 ? secret : '';
}

function signPayload(encodedPayload, secret) {
  return createHmac('sha256', secret).update(encodedPayload).digest('base64url');
}

export function createSessionToken(user) {
  const secret = getSessionSecret();
  if (!secret) {
    throw new Error('伺服器尚未設定 SESSION_SECRET（至少 16 字元）');
  }
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    email: String(user.email || '').trim().toLowerCase(),
    name: String(user.name || '').slice(0, 80),
    picture: String(user.picture || '').slice(0, 500),
    iat: now,
    exp: now + SESSION_TTL_SECONDS
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = signPayload(encodedPayload, secret);
  return `${encodedPayload}.${signature}`;
}

export function parseCookies(request) {
  const header = request.headers.get('cookie') || '';
  const result = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export function verifySession(request) {
  const secret = getSessionSecret();
  if (!secret) return null;

  const cookies = parseCookies(request);
  const token = cookies[COOKIE_NAME];
  if (!token || typeof token !== 'string') return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) return null;

  const expectedSig = signPayload(encodedPayload, secret);
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    const now = Math.floor(Date.now() / 1000);
    if (!payload || typeof payload.email !== 'string' || typeof payload.exp !== 'number') {
      return null;
    }
    if (payload.exp <= now) return null;
    if (!isEmailAllowed(payload.email)) return null;
    return {
      email: payload.email,
      name: payload.name || payload.email,
      picture: payload.picture || ''
    };
  } catch {
    return null;
  }
}

function isSecureRequest(request) {
  if (process.env.VERCEL === '1') return true;
  const proto = request.headers.get('x-forwarded-proto');
  if (proto) return proto.split(',')[0].trim() === 'https';
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return true;
  }
}

export function buildSessionCookieHeader(request, token) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`
  ];
  if (isSecureRequest(request)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearCookieHeader(request) {
  const parts = [
    `${COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecureRequest(request)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function verifySameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true; // Non-CORS / same-origin clients without Origin header
  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '').trim().toLowerCase();
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export function checkRateLimit(identifier) {
  const key = String(identifier || 'anonymous').toLowerCase();
  const now = Date.now();
  const existing = userRequestWindows.get(key) || [];
  const recent = existing.filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) {
    userRequestWindows.set(key, recent);
    const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - recent[0])) / 1000));
    return { allowed: false, retryAfterSec };
  }
  recent.push(now);
  userRequestWindows.set(key, recent);
  if (userRequestWindows.size > 500) {
    for (const [k, list] of userRequestWindows.entries()) {
      if (!list.length || now - list[list.length - 1] >= RATE_WINDOW_MS) {
        userRequestWindows.delete(k);
      }
    }
  }
  return { allowed: true, retryAfterSec: 0 };
}

export async function verifyGoogleIdToken(credential) {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  if (!clientId) {
    return { ok: false, status: 500, error: '伺服器尚未設定 GOOGLE_CLIENT_ID 環境變數' };
  }
  if (!credential || typeof credential !== 'string' || credential.length > 8192) {
    return { ok: false, status: 400, error: '無效的 Google 登入憑證' };
  }

  const body = new URLSearchParams({ id_token: credential });
  const res = await fetch('https://oauth2.googleapis.com/tokeninfo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  if (!res.ok) {
    return { ok: false, status: 401, error: 'Google 登入憑證驗證失敗或已過期，請重新登入' };
  }

  const info = await res.json();
  if (!info || info.aud !== clientId) {
    return { ok: false, status: 401, error: 'Google Client ID 不符，請確認環境變數設定' };
  }
  const validIssuers = ['https://accounts.google.com', 'accounts.google.com'];
  if (!validIssuers.includes(info.iss)) {
    return { ok: false, status: 401, error: '無效的憑證簽發者' };
  }
  const emailVerified = info.email_verified === true || info.email_verified === 'true';
  if (!emailVerified || !info.email) {
    return { ok: false, status: 401, error: '此 Google 帳號尚未驗證電子郵件' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (!info.exp || Number(info.exp) <= now) {
    return { ok: false, status: 401, error: 'Google 登入憑證已過期，請重新登入' };
  }

  const email = String(info.email).trim().toLowerCase();
  if (getAllowedEmails().length === 0) {
    return { ok: false, status: 500, error: '伺服器尚未設定 ALLOWED_EMAILS 白名單，為確保安全已拒絕登入' };
  }
  if (!isEmailAllowed(email)) {
    return { ok: false, status: 403, error: `帳號 ${email} 未在允許存取名單中` };
  }

  return {
    ok: true,
    user: {
      email,
      name: String(info.name || email).slice(0, 80),
      picture: typeof info.picture === 'string' && info.picture.startsWith('https://') ? info.picture : ''
    }
  };
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate, private',
      ...extraHeaders
    }
  });
}
