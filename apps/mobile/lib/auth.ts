/**
 * App 端登录：系统浏览器打开 Web 登录页 → 深链回调携带一次性授权码 → 用授权码 + PKCE verifier 换取会话。
 * 会话 token 只保存在 expo-secure-store，深链 URL 中不包含长期会话 token。
 */
import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';
import { Platform } from 'react-native';
import type {
  MobileAuthExchangeResponse,
  MobileAuthStartResponse,
  MobileSessionResponse,
  MobileUser,
  SupportedLocale,
} from '@lucky/api';
import { API_URL } from './i18n';

const SESSION_KEY = 'lucky.session.v1';

export interface StoredSession {
  token: string;
  expiresAt: string;
  user: MobileUser;
}

export class MobileAuthError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'MobileAuthError';
    this.code = code;
  }
}

function base64Url(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 3) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += alphabet[((b1 & 15) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += alphabet[b2 & 63];
  }
  return out;
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value, {
    encoding: Crypto.CryptoEncoding.BASE64,
  });
  return digest.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 深链回调地址：优先使用 EXPO_PUBLIC_MOBILE_REDIRECT_URI（例如 Expo Go 或自定义 scheme），
 * 否则按 app.config.ts 的 scheme 生成 `<scheme>://auth/callback`
 *（正式版 lucky://auth/callback，内网测试版 lucky-lan://auth/callback）。
 * 必须与服务端 MOBILE_AUTH_REDIRECT_URIS 白名单保持一致。
 */
export function getRedirectUri(): string {
  const configured = process.env.EXPO_PUBLIC_MOBILE_REDIRECT_URI;
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim();
  const configuredScheme = Constants.expoConfig?.scheme;
  const scheme = Array.isArray(configuredScheme) ? configuredScheme[0] : configuredScheme;
  return `${typeof scheme === 'string' && scheme.length > 0 ? scheme : 'lucky'}://auth/callback`;
}

function deviceInfo(): string {
  const name = typeof Constants.deviceName === 'string' ? Constants.deviceName : '';
  return `${Platform.OS}${name ? ` · ${name}` : ''}`.slice(0, 120);
}

async function readStored(): Promise<StoredSession | null> {
  try {
    const raw = await SecureStore.getItemAsync(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (typeof parsed.token !== 'string' || typeof parsed.expiresAt !== 'string' || !parsed.user) return null;
    return parsed as StoredSession;
  } catch {
    return null;
  }
}

async function writeStored(session: StoredSession): Promise<void> {
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session), {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
  });
}

export async function clearSession(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(SESSION_KEY);
  } catch {
    // 存储不可用时忽略
  }
}

export async function getSessionToken(): Promise<string | null> {
  const stored = await readStored();
  if (!stored) return null;
  if (new Date(stored.expiresAt).getTime() <= Date.now()) {
    await clearSession();
    return null;
  }
  return stored.token;
}

/** 读取本地会话并向服务端校验；会话失效（401）时清除本地存储 */
export async function getSession(): Promise<MobileUser | null> {
  const stored = await readStored();
  if (!stored) return null;
  if (new Date(stored.expiresAt).getTime() <= Date.now()) {
    await clearSession();
    return null;
  }
  try {
    const res = await fetch(`${API_URL}/api/mobile/auth/session`, {
      headers: { Authorization: `Bearer ${stored.token}`, Accept: 'application/json' },
    });
    if (res.status === 401) {
      await clearSession();
      return null;
    }
    if (!res.ok) return stored.user;
    const data = (await res.json()) as MobileSessionResponse;
    await writeStored({ ...stored, user: data.user });
    return data.user;
  } catch {
    // 离线时保留已登录状态，存盘等网络操作会再提示失败
    return stored.user;
  }
}

function parseQuery(url: string): Record<string, string> {
  const index = url.indexOf('?');
  if (index < 0) return {};
  const result: Record<string, string> = {};
  for (const part of url.slice(index + 1).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = eq < 0 ? part : part.slice(0, eq);
    const value = eq < 0 ? '' : part.slice(eq + 1);
    result[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, ' '));
  }
  return result;
}

export async function signInWithWeb(locale: SupportedLocale): Promise<{ user: MobileUser | null; cancelled: boolean }> {
  const verifier = base64Url(Crypto.getRandomBytes(32));
  const codeChallenge = await sha256Base64Url(verifier);
  const redirectUri = getRedirectUri();

  const startRes = await fetch(`${API_URL}/api/mobile/auth/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ redirectUri, codeChallenge, locale, deviceInfo: deviceInfo() }),
  });
  if (!startRes.ok) throw new MobileAuthError('start_failed');
  const started = (await startRes.json()) as MobileAuthStartResponse;

  const browserResult = await WebBrowser.openAuthSessionAsync(started.loginUrl, redirectUri);
  if (browserResult.type !== 'success' || !browserResult.url) {
    return { user: null, cancelled: true };
  }
  if (!browserResult.url.startsWith(`${redirectUri}?`)) throw new MobileAuthError('invalid_callback');
  const query = parseQuery(browserResult.url);
  const code = query.code;
  const state = query.state;
  if (!code || !state || state !== started.state) throw new MobileAuthError('invalid_callback');

  const exchangeRes = await fetch(`${API_URL}/api/mobile/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ code, state, verifier }),
  });
  if (!exchangeRes.ok) throw new MobileAuthError('exchange_failed');
  const exchanged = (await exchangeRes.json()) as MobileAuthExchangeResponse;
  await writeStored({ token: exchanged.token, expiresAt: exchanged.expiresAt, user: exchanged.user });
  return { user: exchanged.user, cancelled: false };
}

export async function signOut(): Promise<void> {
  const stored = await readStored();
  try {
    if (stored?.token) {
      await fetch(`${API_URL}/api/mobile/auth/sign-out`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${stored.token}`, Accept: 'application/json' },
      });
    }
  } catch {
    // 网络失败也要清掉本地会话
  }
  await clearSession();
}
