/**
 * 通用 Web 安全小工具：安全响应头、cookie 解析、客户端 IP、固定窗口限流。
 * 目的只有一个：别让一个脚本把服务打死，也别让浏览器把页面凭空嵌走。
 */

export function securityHeaders(res, { isHtml = false } = {}) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'same-origin');
  res.setHeader('permissions-policy', 'camera=(self), microphone=(), geolocation=()');
  res.setHeader(
    'content-security-policy',
    [
      "default-src 'self'",
      "img-src 'self' data: blob:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      "font-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      isHtml ? "frame-ancestors 'none'" : '',
    ]
      .filter(Boolean)
      .join('; '),
  );
  if (isHtml) res.setHeader('cache-control', 'no-store');
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    let value = part.slice(idx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export function clientIp(req, { trustProxy = false } = {}) {
  if (trustProxy) {
    const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket?.remoteAddress ?? '-';
}

/**
 * 固定窗口计数器：同一个 key（IP / IP+账号）在 windowMs 内超过 limit 次就拒绝。
 * 内存态即可——单机小工具，重启清零不算问题。
 */
export class RateLimiter {
  constructor() {
    this.buckets = new Map();
    this.lastSweep = Date.now();
  }

  take(key, { limit, windowMs }) {
    const now = Date.now();
    if (now - this.lastSweep > 60_000) this.sweep(now);
    const bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, remaining: limit - 1, retryAfterMs: 0 };
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      return { allowed: false, remaining: 0, retryAfterMs: bucket.resetAt - now };
    }
    return { allowed: true, remaining: limit - bucket.count, retryAfterMs: 0 };
  }

  sweep(now = Date.now()) {
    for (const [key, bucket] of this.buckets) {
      if (now >= bucket.resetAt) this.buckets.delete(key);
    }
    this.lastSweep = now;
  }
}

/** 简单 CORS 兜底：只允许同源（或本地开发端口）发起的写请求 */
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) {
    // 没有 Origin 说明不是浏览器跨站请求（curl / 同源表单可能省略）
    return true;
  }
  try {
    const host = req.headers.host;
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
