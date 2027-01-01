/**
 * 服务端接口通用的安全工具：受限请求体读取、同源校验、Cookie 解析、限流。
 * 供 Node 服务端与测试使用。
 */
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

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

/** 固定时间窗限流器。容量不足时拒绝新 key，保留活跃桶的计数。 */
export class FixedWindowRateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private lastCheckedAt = -Infinity;

  constructor(limit: number, windowMs: number, maxBuckets = 4096) {
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) throw new RangeError('Invalid bucket capacity');
    this.limit = Math.max(1, Math.floor(limit));
    this.windowMs = Math.max(1, Math.floor(windowMs));
    this.maxBuckets = maxBuckets;
  }

  check(key: string, now: number = Date.now()): RateLimitResult {
    // Clamping backwards clock changes preserves expiry order.
    now = this.lastCheckedAt = Math.max(now, this.lastCheckedAt);
    let removed = 0;
    for (const [oldestKey, oldest] of this.buckets) {
      if (removed === 32 || oldest.resetAt > now) break;
      this.buckets.delete(oldestKey);
      removed += 1;
    }
    let bucket = this.buckets.get(key);
    if (bucket && bucket.resetAt <= now) {
      this.buckets.delete(key);
      bucket = undefined;
    }
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) {
        return this.blocked(this.buckets.values().next().value!.resetAt, now);
      }
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= this.limit) {
      return this.blocked(bucket.resetAt, now);
    }
    bucket.count += 1;
    return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, this.limit - bucket.count) };
  }

  reset(): void {
    this.buckets.clear();
    this.lastCheckedAt = -Infinity;
  }

  private blocked(resetAt: number, now: number): RateLimitResult {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)), remaining: 0 };
  }
}

/**
 * Route handlers have no peer socket address. The ingress authenticates itself
 * with a server-only secret and must overwrite both headers on a private or encrypted hop.
 */
export function clientIpFromHeaders(
  headers: { get(name: string): string | null },
  trustedProxySecret?: string,
): string {
  if (!trustedProxySecret || !/^[A-Za-z0-9_-]{32,}$/.test(trustedProxySecret)) return 'unknown';
  const proof = headers.get('x-lucky-proxy-secret');
  if (!proof || proof.length !== trustedProxySecret.length) return 'unknown';
  const supplied = Buffer.from(proof);
  const expected = Buffer.from(trustedProxySecret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return 'unknown';

  const ip = headers.get('x-lucky-client-ip') ?? '';
  if (ip.length > 45 || ip.includes('%')) return 'unknown';
  const version = isIP(ip);
  if (version === 4) return ip;
  if (version !== 6) return 'unknown';
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}
