/**
 * App 端 Web 登录的授权码流程（OAuth 2.0 授权码 + PKCE 的简化实现）：
 *
 * 1. App 生成 PKCE verifier/challenge，调用 /api/mobile/auth/start 创建一次性登录请求（state）。
 * 2. App 用系统浏览器打开登录页（携带 state），用户用 Google / LINE / 测试账号登录。
 * 3. 登录完成后 Web 服务端校验会话，消费 state 并签发一次性、短时的授权码，
 *    经深链 lucky://auth/callback?code=...&state=... 回到 App（深链里不放长期会话 token）。
 * 4. App 用授权码 + verifier 调用 /api/mobile/auth/exchange 换取会话 token；
 *    授权码只能使用一次，且必须通过 PKCE 校验。
 *
 * 本模块依赖 Node 内置 crypto，仅服务端和测试使用（不要从 App 端运行时导入）。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isSupportedLocale, type SupportedLocale } from './readings.ts';

/** 默认允许的深链回调地址（与 apps/mobile/app.config.ts 的 scheme 对应） */
export const DEFAULT_MOBILE_REDIRECT_URIS = ['lucky://auth/callback', 'lucky-lan://auth/callback'] as const;

/** 登录页等待用户完成授权的有效期 */
export const MOBILE_AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;
/** 一次性授权码有效期 */
export const MOBILE_AUTH_CODE_TTL_MS = 2 * 60 * 1000;

const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,200}$/;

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
  return allowlist.includes(uri);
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

export type MobileAuthErrorCode =
  | 'invalid_request'
  | 'invalid_redirect_uri'
  | 'invalid_code_challenge'
  | 'invalid_locale'
  | 'invalid_state'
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
  redirectUri: string;
  codeChallenge: string;
  locale: SupportedLocale;
  expiresAt: Date;
  consumedAt: Date | null;
}

export interface MobileAuthCodeRecord {
  id: string;
  codeHash: string;
  stateHash: string;
  userId: string;
  sessionToken: string;
  sessionExpiresAt: Date;
  redirectUri: string;
  codeChallenge: string;
  locale: SupportedLocale;
  expiresAt: Date;
  consumedAt: Date | null;
}

export interface MobileAuthStore {
  createRequest(input: {
    stateHash: string;
    redirectUri: string;
    codeChallenge: string;
    locale: SupportedLocale;
    expiresAt: Date;
  }): Promise<void>;
  /** 不消费，仅查询仍然有效的待登录请求（用于未登录时跳回登录页） */
  peekRequest(stateHash: string, now: Date): Promise<MobileAuthRequestRecord | null>;
  /** 原子消费：只有未消费且未过期的请求会返回记录 */
  consumeRequest(stateHash: string, now: Date): Promise<MobileAuthRequestRecord | null>;
  createCode(input: {
    codeHash: string;
    stateHash: string;
    userId: string;
    sessionToken: string;
    sessionExpiresAt: Date;
    redirectUri: string;
    codeChallenge: string;
    locale: SupportedLocale;
    expiresAt: Date;
  }): Promise<void>;
  /** 原子消费：授权码只能成功换取一次 */
  consumeCode(codeHash: string, now: Date): Promise<MobileAuthCodeRecord | null>;
}

export async function createMobileAuthRequest(
  store: MobileAuthStore,
  raw: unknown,
  options: { allowlist?: readonly string[]; now?: Date } = {},
): Promise<{ state: string; locale: SupportedLocale; expiresAt: Date }> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new MobileAuthError('invalid_request', 400);
  const body = raw as Record<string, unknown>;
  const { redirectUri, codeChallenge, locale } = body;

  if (typeof redirectUri !== 'string' || !isAllowedRedirectUri(redirectUri, options.allowlist ?? DEFAULT_MOBILE_REDIRECT_URIS)) {
    throw new MobileAuthError('invalid_redirect_uri', 400);
  }
  if (!isValidPkceChallenge(codeChallenge)) throw new MobileAuthError('invalid_code_challenge', 400);
  if (!isSupportedLocale(locale)) throw new MobileAuthError('invalid_locale', 400);

  const now = options.now ?? new Date();
  const state = generateOpaqueToken(32);
  const expiresAt = new Date(now.getTime() + MOBILE_AUTH_REQUEST_TTL_MS);
  await store.createRequest({
    stateHash: sha256Hex(state),
    redirectUri,
    codeChallenge,
    locale,
    expiresAt,
  });
  return { state, locale, expiresAt };
}

export async function issueMobileAuthCode(
  store: MobileAuthStore,
  params: { state: string; userId: string; sessionToken: string; sessionExpiresAt: Date },
  options: { now?: Date } = {},
): Promise<{ code: string; state: string; redirectUri: string; expiresAt: Date }> {
  if (!OPAQUE_TOKEN_PATTERN.test(params.state)) throw new MobileAuthError('invalid_state', 400);
  const now = options.now ?? new Date();
  const request = await store.consumeRequest(sha256Hex(params.state), now);
  if (!request) throw new MobileAuthError('invalid_state', 400);

  const code = generateOpaqueToken(32);
  const expiresAt = new Date(now.getTime() + MOBILE_AUTH_CODE_TTL_MS);
  await store.createCode({
    codeHash: sha256Hex(code),
    stateHash: request.stateHash,
    userId: params.userId,
    sessionToken: params.sessionToken,
    sessionExpiresAt: params.sessionExpiresAt,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    locale: request.locale,
    expiresAt,
  });
  return { code, state: params.state, redirectUri: request.redirectUri, expiresAt };
}

export function buildMobileDeepLink(redirectUri: string, code: string, state: string): string {
  const separator = redirectUri.includes('?') ? '&' : '?';
  return `${redirectUri}${separator}code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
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
  if (!safeEqualString(sha256Hex(input.state), record.stateHash)) throw new MobileAuthError('invalid_state', 400);
  if (!verifyPkceS256(input.verifier, record.codeChallenge)) throw new MobileAuthError('invalid_verifier', 400);

  return {
    token: record.sessionToken,
    userId: record.userId,
    sessionExpiresAt: record.sessionExpiresAt.toISOString(),
    locale: record.locale,
  };
}
