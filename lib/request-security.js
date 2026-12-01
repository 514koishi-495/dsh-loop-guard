import { randomBytes, timingSafeEqual } from 'node:crypto';

export function createRequestSecurity() {
  const token = randomBytes(32).toString('hex');
  return {
    token,
    valid(req) {
      if (!sameOrigin(req, true)) return false;
      const supplied = req.headers?.['x-loop-guard-token'];
      return typeof supplied === 'string' && /^[a-f0-9]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
    },
  };
}

export function sameOrigin(req, required = false) {
  if (['cross-site', 'same-site'].includes(req.headers?.['sec-fetch-site'])) return false;
  const raw = req.headers?.origin;
  if (!raw) return !required;
  try {
    const origin = new URL(raw), host = String(req.headers?.host || '').toLowerCase();
    // Local service only. Host must not turn a DNS rebinding request into its own authority.
    return ['http:', 'https:'].includes(origin.protocol) && origin.host.toLowerCase() === host &&
      ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname.toLowerCase());
  } catch { return false; }
}

export async function readJson(req, maximum = 8192) {
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers?.['content-type'] || ''))) throw new Error('请求必须使用 JSON。');
  let size = 0; const chunks = [];
  for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > maximum) throw new Error('请求过大。'); chunks.push(bytes); }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求格式不正确。');
  return value;
}

export function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify(body));
}
