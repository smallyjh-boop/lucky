/**
 * App 端 Web 登录的授权码流程（OAuth 2.0 授权码 + PKCE 的简化实现）：
 *
 * 1. App 生成 PKCE verifier/challenge，调用 /api/mobile/auth/start 创建一次性登录请求（state + 浏览器绑定值）。
 * 2. App 用系统浏览器打开登录页（先经过 /api/mobile/auth/bind 写入 HttpOnly 事务绑定 Cookie），
 *    用户用 Google / LINE / 测试账号登录。
 * 3. 登录后 Web 页面用 GET 展示确认页（账号、设备、回调地址），用户点击「授权登录该 App」后
 *    浏览器 POST /api/mobile/auth/complete（同源 + CSRF + Cookie 绑定校验）。
 *    服务端原子批准并消费 state，签发一次性、短时授权码，经深链 lucky://auth/callback?code=...&state=... 回到 App。
 * 4. App 用授权码 + verifier 调用 /api/mobile/auth/exchange 换取**独立的移动会话 token**；
 *    授权码只能使用一次且必须通过 PKCE 校验，数据库只保存移动 token 的哈希。
 *
 * 本模块依赖 Node 内置 crypto，仅服务端和测试使用（不要从 App 端运行时导入）。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mobileCallbackPrefix, OPAQUE_TOKEN_PATTERN } from './mobile-callback.ts';
import { isSupportedLocale, type MobileUser, type SupportedLocale } from './readings.ts';

/** 默认允许的深链回调地址（与 apps/mobile/app.config.ts 的 scheme 对应） */
export const DEFAULT_MOBILE_REDIRECT_URIS = ['lucky://auth/callback', 'lucky-lan://auth/callback'] as const;

/** 登录页等待用户完成授权的有效期 */
export const MOBILE_AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;
/** 一次性授权码有效期 */
export const MOBILE_AUTH_CODE_TTL_MS = 2 * 60 * 1000;
/** 独立移动会话有效期 */
export const MOBILE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 浏览器事务绑定 Cookie 名称（HttpOnly，值只保存哈希在数据库） */
export const MOBILE_AUTH_COOKIE_NAME = 'lucky_mobile_auth';

const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const CSRF_PATTERN = /^[a-f0-9]{64}$/;
const DEVICE_INFO_MAX = 120;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function parseRedirectAllowlist(envValue: string | undefined): string[] {
  if (!envValue) return [...DEFAULT_MOBILE_REDIRECT_URIS];
  const values = envValue
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return values.length > 0 ? values : [...DEFAULT_MOBILE_REDIRECT_URIS];
}

export function isAllowedRedirectUri(uri: string, allowlist: readonly string[] = DEFAULT_MOBILE_REDIRECT_URIS): boolean {
  return allowlist.includes(uri) && mobileCallbackPrefix(uri) !== null;
}

export function isValidPkceChallenge(challenge: unknown): challenge is string {
  return typeof challenge === 'string' && PKCE_CHALLENGE_PATTERN.test(challenge);
}

export function isValidPkceVerifier(verifier: unknown): verifier is string {
  return typeof verifier === 'string' && PKCE_VERIFIER_PATTERN.test(verifier);
}

/** S256：challenge = BASE64URL(SHA-256(verifier)) */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!isValidPkceVerifier(verifier) || !isValidPkceChallenge(challenge)) return false;
  const computed = Buffer.from(sha256Base64Url(verifier), 'utf8');
  const expected = Buffer.from(challenge, 'utf8');
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

function safeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function normalizeDeviceInfo(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return cleaned.slice(0, DEVICE_INFO_MAX);
}

export type MobileAuthErrorCode =
  | 'invalid_request'
  | 'invalid_redirect_uri'
  | 'invalid_code_challenge'
  | 'invalid_locale'
  | 'invalid_state'
  | 'invalid_binding'
  | 'invalid_csrf'
  | 'invalid_code'
  | 'invalid_verifier'
  | 'invalid_session';

export class MobileAuthError extends Error {
  readonly code: MobileAuthErrorCode;
  readonly status: 400 | 401 | 403;

  constructor(code: MobileAuthErrorCode, status: 400 | 401 | 403) {
    super(code);
    this.name = 'MobileAuthError';
    this.code = code;
    this.status = status;
  }
}

export interface MobileAuthRequestRecord {
  id: string;
  stateHash: string;
  browserBindingHash: string;
  redirectUri: string;
  codeChallenge: string;
  locale: SupportedLocale;
  deviceInfo: string;
  expiresAt: Date;
  approvedAt: Date | null;
  approvedByUserId: string | null;
  consumedAt: Date | null;
}

export interface MobileAuthCodeRecord {
  id: string;
  codeHash: string;
  stateHash: string;
  userId: string;
  deviceInfo: string;
  approvedAt: Date | null;
  redirectUri: string;
  codeChallenge: string;
  locale: SupportedLocale;
  expiresAt: Date;
  consumedAt: Date | null;
}

export interface MobileAuthSessionRecord {
  id: string;
  userId: string;
  deviceInfo: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

export interface MobileAuthSessionUser {
  session: MobileAuthSessionRecord;
  user: MobileUser;
}

export interface MobileAuthStore {
  createRequest(input: {
    stateHash: string;
    browserBindingHash: string;
    redirectUri: string;
    codeChallenge: string;
    locale: SupportedLocale;
    deviceInfo: string;
    expiresAt: Date;
  }): Promise<void>;
  /** 不消费，仅查询仍然有效的待登录请求（用于登录页/确认页展示） */
  peekRequest(stateHash: string, now: Date): Promise<MobileAuthRequestRecord | null>;
  /**
   * 原子批准并消费待登录请求：只有未消费、未过期、未批准且浏览器绑定哈希匹配时成功。
   * 同时写入 approvedAt / approvedByUserId / consumedAt。
   */
  approveRequest(input: {
    stateHash: string;
    browserBindingHash: string;
    userId: string;
    now: Date;
  }): Promise<MobileAuthRequestRecord | null>;
  createCode(input: {
    codeHash: string;
    stateHash: string;
    userId: string;
    deviceInfo: string;
    approvedAt: Date;
    redirectUri: string;
    codeChallenge: string;
    locale: SupportedLocale;
    expiresAt: Date;
  }): Promise<void>;
  /** 原子消费：授权码只能成功换取一次 */
  consumeCode(codeHash: string, now: Date): Promise<MobileAuthCodeRecord | null>;
  /** 创建独立移动会话：只保存 token 哈希，不保存明文 */
  createSession(input: {
    tokenHash: string;
    userId: string;
    deviceInfo: string;
    expiresAt: Date;
    now: Date;
  }): Promise<void>;
  /** 按 token 哈希查找未撤销、未过期的移动会话及用户信息 */
  findActiveSession(input: { tokenHash: string; now: Date }): Promise<MobileAuthSessionUser | null>;
  /** 只撤销指定哈希对应的移动会话，不影响同账号的 Web 会话 */
  revokeSession(input: { tokenHash: string; now: Date }): Promise<boolean>;
  /** 清理过期的登录请求、授权码与已失效会话 */
  cleanupExpired(now: Date): Promise<void>;
}

export async function createMobileAuthRequest(
  store: MobileAuthStore,
  raw: unknown,
  options: { allowlist?: readonly string[]; now?: Date } = {},
): Promise<{ state: string; binding: string; locale: SupportedLocale; expiresAt: Date }> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new MobileAuthError('invalid_request', 400);
  const body = raw as Record<string, unknown>;
  const { redirectUri, codeChallenge, locale, deviceInfo } = body;

  if (typeof redirectUri !== 'string' || !isAllowedRedirectUri(redirectUri, options.allowlist ?? DEFAULT_MOBILE_REDIRECT_URIS)) {
    throw new MobileAuthError('invalid_redirect_uri', 400);
  }
  if (!isValidPkceChallenge(codeChallenge)) throw new MobileAuthError('invalid_code_challenge', 400);
  if (!isSupportedLocale(locale)) throw new MobileAuthError('invalid_locale', 400);
  if (deviceInfo !== undefined && typeof deviceInfo !== 'string') throw new MobileAuthError('invalid_request', 400);

  const now = options.now ?? new Date();
  const state = generateOpaqueToken(32);
  const binding = generateOpaqueToken(32);
  const expiresAt = new Date(now.getTime() + MOBILE_AUTH_REQUEST_TTL_MS);
  await store.createRequest({
    stateHash: sha256Hex(state),
    browserBindingHash: sha256Hex(binding),
    redirectUri,
    codeChallenge,
    locale,
    deviceInfo: normalizeDeviceInfo(deviceInfo),
    expiresAt,
  });
  return { state, binding, locale, expiresAt };
}

/** 校验 state 与浏览器绑定值，仅查询不消费；任何不匹配都返回 null */
export async function verifyMobileAuthRequest(
  store: MobileAuthStore,
  params: { state: string; binding: string; now?: Date },
): Promise<MobileAuthRequestRecord | null> {
  if (!OPAQUE_TOKEN_PATTERN.test(params.state) || !OPAQUE_TOKEN_PATTERN.test(params.binding)) return null;
  const now = params.now ?? new Date();
  const record = await store.peekRequest(sha256Hex(params.state), now);
  if (!record) return null;
  if (!record.browserBindingHash || !safeEqualString(sha256Hex(params.binding), record.browserBindingHash)) return null;
  return record;
}

/** 确认页 CSRF token：由 HttpOnly 绑定 Cookie 与 state 推导，跨站无法获取 */
export function computeMobileAuthCsrfToken(binding: string, state: string): string {
  return sha256Hex(`lucky-mobile-auth-csrf:v1:${binding}:${state}`);
}

export function verifyMobileAuthCsrfToken(binding: string, state: string, token: unknown): boolean {
  if (typeof token !== 'string' || !CSRF_PATTERN.test(token)) return false;
  return safeEqualString(computeMobileAuthCsrfToken(binding, state), token);
}

/**
 * 用户在确认页点击「授权登录该 App」后调用：
 * 必须同时提供 state、浏览器绑定值、CSRF token 与已登录用户 id，
 * 服务端原子批准请求并签发一次性授权码（不携带/不保存 Web session token）。
 */
export async function issueMobileAuthCode(
  store: MobileAuthStore,
  params: {
    state: string;
    binding: string;
    csrf: string;
    userId: string;
    deviceInfo?: string;
  },
  options: { now?: Date } = {},
): Promise<{ code: string; state: string; redirectUri: string; expiresAt: Date }> {
  if (!OPAQUE_TOKEN_PATTERN.test(params.state)) throw new MobileAuthError('invalid_state', 400);
  if (!OPAQUE_TOKEN_PATTERN.test(params.binding)) throw new MobileAuthError('invalid_binding', 400);
  if (!verifyMobileAuthCsrfToken(params.binding, params.state, params.csrf)) {
    throw new MobileAuthError('invalid_csrf', 400);
  }
  if (typeof params.userId !== 'string' || params.userId.length === 0) {
    throw new MobileAuthError('invalid_session', 401);
  }

  const now = options.now ?? new Date();
  const request = await store.approveRequest({
    stateHash: sha256Hex(params.state),
    browserBindingHash: sha256Hex(params.binding),
    userId: params.userId,
    now,
  });
  if (!request || !request.approvedAt) throw new MobileAuthError('invalid_state', 400);

  const code = generateOpaqueToken(32);
  const expiresAt = new Date(now.getTime() + MOBILE_AUTH_CODE_TTL_MS);
  await store.createCode({
    codeHash: sha256Hex(code),
    stateHash: request.stateHash,
    userId: params.userId,
    deviceInfo: normalizeDeviceInfo(params.deviceInfo) || request.deviceInfo,
    approvedAt: request.approvedAt,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    locale: request.locale,
    expiresAt,
  });
  return { code, state: params.state, redirectUri: request.redirectUri, expiresAt };
}

export function buildMobileDeepLink(redirectUri: string, code: string, state: string): string {
  const prefix = mobileCallbackPrefix(redirectUri);
  if (!prefix) throw new MobileAuthError('invalid_redirect_uri', 400);
  return `${prefix}code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
}

export interface ParsedMobileExchange {
  code: string;
  state: string;
  verifier: string;
}

export function parseMobileExchangeInput(raw: unknown): ParsedMobileExchange {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new MobileAuthError('invalid_request', 400);
  const body = raw as Record<string, unknown>;
  const { code, state, verifier } = body;
  if (typeof code !== 'string' || !OPAQUE_TOKEN_PATTERN.test(code)) throw new MobileAuthError('invalid_request', 400);
  if (typeof state !== 'string' || !OPAQUE_TOKEN_PATTERN.test(state)) throw new MobileAuthError('invalid_state', 400);
  if (!isValidPkceVerifier(verifier)) throw new MobileAuthError('invalid_verifier', 400);
  return { code, state, verifier };
}

export async function exchangeMobileAuthCode(
  store: MobileAuthStore,
  raw: unknown,
  options: { now?: Date } = {},
): Promise<{ token: string; userId: string; sessionExpiresAt: string; locale: SupportedLocale }> {
  const input = parseMobileExchangeInput(raw);
  const now = options.now ?? new Date();
  // 先原子消费授权码：无论后续 PKCE/state 是否通过，这个码都不能再次使用
  const record = await store.consumeCode(sha256Hex(input.code), now);
  if (!record) throw new MobileAuthError('invalid_code', 400);
  // 授权码必须来自已获用户 POST 明确批准的登录请求
  if (!record.approvedAt) throw new MobileAuthError('invalid_code', 400);
  if (!safeEqualString(sha256Hex(input.state), record.stateHash)) throw new MobileAuthError('invalid_state', 400);
  if (!verifyPkceS256(input.verifier, record.codeChallenge)) throw new MobileAuthError('invalid_verifier', 400);

  // 签发独立的移动会话 token：数据库只保存哈希，App 拿到明文后存 SecureStore
  const token = generateOpaqueToken(32);
  const sessionExpiresAt = new Date(now.getTime() + MOBILE_SESSION_TTL_MS);
  await store.createSession({
    tokenHash: sha256Hex(token),
    userId: record.userId,
    deviceInfo: record.deviceInfo,
    expiresAt: sessionExpiresAt,
    now,
  });

  return {
    token,
    userId: record.userId,
    sessionExpiresAt: sessionExpiresAt.toISOString(),
    locale: record.locale,
  };
}

export function extractBearerToken(authorization: string | null | undefined): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (!match) return null;
  const token = match[1];
  if (!token || !OPAQUE_TOKEN_PATTERN.test(token)) return null;
  return token;
}

/** 解析 App 的 Authorization: Bearer <mobile token>，只按哈希查询移动会话 */
export async function resolveMobileBearerSession(
  store: MobileAuthStore,
  authorization: string | null | undefined,
  now: Date = new Date(),
): Promise<MobileAuthSessionUser | null> {
  const token = extractBearerToken(authorization);
  if (!token) return null;
  const found = await store.findActiveSession({ tokenHash: sha256Hex(token), now });
  if (!found) return null;
  if (found.session.revokedAt) return null;
  if (found.session.expiresAt.getTime() <= now.getTime()) return null;
  return found;
}

/** 退出登录：只撤销当前移动会话，绝不触碰同账号的 Web 浏览器会话 */
export async function revokeMobileSession(
  store: MobileAuthStore,
  authorization: string | null | undefined,
  now: Date = new Date(),
): Promise<boolean> {
  const token = extractBearerToken(authorization);
  if (!token) return false;
  return store.revokeSession({ tokenHash: sha256Hex(token), now });
}

export async function cleanupExpiredMobileAuth(store: MobileAuthStore, now: Date = new Date()): Promise<void> {
  await store.cleanupExpired(now);
}
