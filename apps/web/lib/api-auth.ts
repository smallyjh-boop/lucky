/** 服务端接口公用：读取会话（网站 Cookie 会话 或 App 独立移动会话）、请求体限流与错误响应 */
import type { MobileUser } from '@lucky/api';
import {
  resolveMobileBearerSession,
  type MobileAuthStore,
} from '@lucky/api/mobile-auth';
import {
  AUTH_BODY_LIMIT,
  JSON_BODY_LIMIT,
  isSameOriginWrite,
  readJsonBodyLimited,
  readTextBodyLimited,
} from '@lucky/api/http-security';
import { auth } from './auth';
import { mobileAuthStore } from './mobile-auth-db';

export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export interface RequestUser {
  id: string;
  name: string;
  email: string;
  image: string | null;
  locale: string;
}

export type RequestAuth =
  | {
      kind: 'web';
      user: RequestUser;
      session: { id: string; expiresAt: Date };
    }
  | {
      kind: 'mobile';
      user: RequestUser;
      session: { id: string; expiresAt: Date; deviceInfo: string };
    };

function toRequestUser(user: {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  locale?: unknown;
}): RequestUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    locale: typeof user.locale === 'string' && user.locale.length > 0 ? user.locale : 'th',
  };
}

/** 只读取 Web 浏览器 Cookie 会话（用于移动授权确认等只允许网页会话的接口） */
export async function getWebSession(request: Request): Promise<RequestAuth | null> {
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) return null;
  const expiresAt = new Date(session.session.expiresAt);
  if (expiresAt.getTime() <= Date.now()) return null;
  return {
    kind: 'web',
    user: toRequestUser(session.user),
    session: { id: session.session.id, expiresAt },
  };
}

/**
 * 读取请求会话：
 * - 带 Authorization: Bearer 时只按移动会话 token 哈希查询 mobile_sessions（不触碰 Better Auth 会话）；
 * - 否则读取网站 Cookie 会话。
 */
export async function getRequestSession(request: Request): Promise<RequestAuth | null> {
  const authorization = request.headers.get('authorization');
  if (authorization !== null) {
    const found = await resolveBearerSession(mobileAuthStore, authorization).catch(() => null);
    if (!found) return null;
    return {
      kind: 'mobile',
      user: toRequestUser(found.user),
      session: {
        id: found.session.id,
        expiresAt: found.session.expiresAt,
        deviceInfo: found.session.deviceInfo,
      },
    };
  }
  return getWebSession(request);
}

async function resolveBearerSession(store: MobileAuthStore, authorization: string) {
  return resolveMobileBearerSession(store, authorization);
}

export function unauthorizedResponse() {
  return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE_HEADERS });
}

export function errorResponse(status: number, error: string, extraHeaders: Record<string, string> = {}) {
  return Response.json({ error }, { status, headers: { ...NO_STORE_HEADERS, ...extraHeaders } });
}

/** 统一的不泄露内部信息的 500 响应（不记录令牌或请求参数） */
export function serverErrorResponse() {
  return errorResponse(500, 'server_error');
}

export function forbiddenOriginResponse() {
  return errorResponse(403, 'forbidden_origin');
}

export function payloadTooLargeResponse() {
  return errorResponse(413, 'payload_too_large');
}

/** 站点对外 origin：优先使用配置的公开地址，否则使用请求自身 origin */
export function getExpectedOrigin(request: Request): string {
  const configured = process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_SITE_URL;
  try {
    return new URL(configured ?? request.url).origin;
  } catch {
    try {
      return new URL(request.url).origin;
    } catch {
      return '';
    }
  }
}

/** Cookie 会话的写请求必须同源（防止 CSRF）；App 的 Bearer 请求由调用方跳过 */
export function isRequestSameOrigin(request: Request): boolean {
  return isSameOriginWrite(request.method, request.headers, getExpectedOrigin(request));
}

export async function readJsonBody(
  request: Request,
  maxBytes: number = JSON_BODY_LIMIT,
): Promise<{ ok: true; body: unknown } | { ok: false; status: 400 | 413 }> {
  return readJsonBodyLimited(request, maxBytes);
}

/** 读取并限制大小的 application/x-www-form-urlencoded 表单（授权确认页 POST 使用） */
export async function readFormBody(
  request: Request,
  maxBytes: number = AUTH_BODY_LIMIT,
): Promise<{ ok: true; params: URLSearchParams } | { ok: false; status: 400 | 413 }> {
  const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') return { ok: false, status: 400 };
  const raw = await readTextBodyLimited(request, maxBytes);
  if (!raw.ok) return { ok: false, status: raw.reason === 'too_large' ? 413 : 400 };
  try {
    return { ok: true, params: new URLSearchParams(raw.text) };
  } catch {
    return { ok: false, status: 400 };
  }
}

export function isMobileUser(user: RequestUser): user is RequestUser & MobileUser {
  return typeof user.id === 'string' && typeof user.email === 'string';
}
