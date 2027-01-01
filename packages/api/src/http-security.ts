/**
 * 服务端接口通用的安全工具：受限请求体读取、同源校验、Cookie 解析、限流。
 * 纯 TypeScript（不依赖 Node crypto / Next），网站、测试都可以直接引用。
 */

/** 普通 JSON 请求体上限（存盘 payload 本身限制 64K 字符，留出多字节编码余量） */
export const JSON_BODY_LIMIT = 256 * 1024;
/** 登录开始/换取等小请求体上限 */
export const AUTH_BODY_LIMIT = 4 * 1024;
/** 授权确认表单上限 */
export const CONSENT_BODY_LIMIT = 2 * 1024;

export interface BodySource {
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text?: () => Promise<string>;
}

export type TextBodyResult = { ok: true; text: string } | { ok: false; reason: 'too_large' | 'invalid' };
export type JsonBodyResult = { ok: true; body: unknown } | { ok: false; status: 400 | 413 };

/**
 * 在解析前限制请求体大小：先检查 Content-Length，再在流式读取时累计字节数，
 * 超过上限立即取消读取并返回 too_large（HTTP 413），避免把超大请求读进内存。
 */
export async function readTextBodyLimited(source: BodySource, maxBytes: number): Promise<TextBodyResult> {
  const contentLength = source.headers.get('content-length');
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength.trim())) return { ok: false, reason: 'invalid' };
    const declared = Number(contentLength);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) return { ok: false, reason: 'too_large' };
  }

  if (!source.body) {
    if (typeof source.text !== 'function') return { ok: false, reason: 'invalid' };
    try {
      const text = await source.text();
      if (new TextEncoder().encode(text).byteLength > maxBytes) return { ok: false, reason: 'too_large' };
      return { ok: true, text };
    } catch {
      return { ok: false, reason: 'invalid' };
    }
  }

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'invalid' };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(merged) };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

export async function readJsonBodyLimited(source: BodySource, maxBytes: number): Promise<JsonBodyResult> {
  const raw = await readTextBodyLimited(source, maxBytes);
  if (!raw.ok) return { ok: false, status: raw.reason === 'too_large' ? 413 : 400 };
  try {
    return { ok: true, body: JSON.parse(raw.text) as unknown };
  } catch {
    return { ok: false, status: 400 };
  }
}

export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const rawValue = trimmed.slice(eq + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }
  return result;
}

export function getCookieValue(header: string | null | undefined, name: string): string | null {
  return parseCookieHeader(header)[name] ?? null;
}

/**
 * 同源写请求校验：Cookie 会话的写操作必须来自本站页面。
 * 只接受 Origin/Referer 与站点 origin 一致，或浏览器明确标记 Sec-Fetch-Site: same-origin；
 * 缺少来源信息、Origin 不一致或 cross-site 一律拒绝。
 */
export function isSameOriginWrite(
  method: string,
  headers: { get(name: string): string | null },
  expectedOrigin: string,
): boolean {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') return true;

  const normalize = (value: string): string | null => {
    try {
      return new URL(value).origin;
    } catch {
      return null;
    }
  };
  const expected = normalize(expectedOrigin);
  if (!expected) return false;

  const origin = headers.get('origin');
  if (origin !== null) return normalize(origin) === expected;

  const fetchSite = headers.get('sec-fetch-site');
  if (fetchSite !== null) return fetchSite.trim().toLowerCase() === 'same-origin';

  const referer = headers.get('referer');
  if (referer !== null) return normalize(referer) === expected;

  return false;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

/** 固定时间窗限流器（按 key 独立计数，过期的桶会定期清理） */
export class FixedWindowRateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(limit: number, windowMs: number) {
    this.limit = Math.max(1, Math.floor(limit));
    this.windowMs = Math.max(1, Math.floor(windowMs));
  }

  check(key: string, now: number = Date.now()): RateLimitResult {
    if (this.buckets.size > 1024) {
      for (const [bucketKey, bucket] of this.buckets) {
        if (bucket.resetAt <= now) this.buckets.delete(bucketKey);
      }
    }
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= this.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
        remaining: 0,
      };
    }
    bucket.count += 1;
    return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, this.limit - bucket.count) };
  }

  reset(): void {
    this.buckets.clear();
  }
}

/** 从反向代理请求头里取客户端 IP，只接受合法的 IP 字符，取不到时归入 unknown */
export function clientIpFromHeaders(headers: { get(name: string): string | null }): string {
  const forwarded = headers.get('x-forwarded-for');
  const candidate = forwarded?.split(',')[0]?.trim() || headers.get('x-real-ip')?.trim() || '';
  if (candidate && candidate.length <= 64 && /^[0-9a-fA-F:.]+$/.test(candidate)) return candidate;
  return 'unknown';
}
