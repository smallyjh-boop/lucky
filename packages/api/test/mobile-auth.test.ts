import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMobileDeepLink,
  createMobileAuthRequest,
  DEFAULT_MOBILE_REDIRECT_URIS,
  exchangeMobileAuthCode,
  issueMobileAuthCode,
  MobileAuthError,
  parseRedirectAllowlist,
  sha256Base64Url,
  sha256Hex,
  verifyPkceS256,
  type MobileAuthCodeRecord,
  type MobileAuthRequestRecord,
  type MobileAuthStore,
} from '../src/mobile-auth.ts';

const VERIFIER = 'verifier-0123456789-abcdefghijklmnopqrstuvwxyz-ABCDEFG';
const CHALLENGE = sha256Base64Url(VERIFIER);

function createMemoryAuthStore(): MobileAuthStore {
  const requests = new Map<string, MobileAuthRequestRecord>();
  const codes = new Map<string, MobileAuthCodeRecord>();
  let seq = 0;
  return {
    async createRequest(input) {
      seq += 1;
      const id = `req-${seq}`;
      requests.set(input.stateHash, { id, ...input, consumedAt: null });
    },
    async peekRequest(stateHash, now) {
      const row = requests.get(stateHash);
      if (!row || row.consumedAt || row.expiresAt.getTime() <= now.getTime()) return null;
      return row;
    },
    async consumeRequest(stateHash, now) {
      const row = requests.get(stateHash);
      if (!row || row.consumedAt || row.expiresAt.getTime() <= now.getTime()) return null;
      row.consumedAt = now;
      return row;
    },
    async createCode(input) {
      seq += 1;
      const id = `code-${seq}`;
      codes.set(input.codeHash, { id, ...input, consumedAt: null });
    },
    async consumeCode(codeHash, now) {
      const row = codes.get(codeHash);
      if (!row || row.consumedAt || row.expiresAt.getTime() <= now.getTime()) return null;
      row.consumedAt = now;
      return row;
    },
  };
}

const startBody = { redirectUri: DEFAULT_MOBILE_REDIRECT_URIS[0], codeChallenge: CHALLENGE, locale: 'th' };

test('PKCE S256 校验与一次性授权码的完整换取流程', async () => {
  const store = createMemoryAuthStore();
  const now = new Date('2026-01-01T00:00:00Z');
  const started = await createMobileAuthRequest(store, startBody, { now });
  assert.match(started.state, /^[A-Za-z0-9_-]{40,}$/);

  const issued = await issueMobileAuthCode(
    store,
    {
      state: started.state,
      userId: 'user-1',
      sessionToken: 'session-token-abc',
      sessionExpiresAt: new Date('2026-01-08T00:00:00Z'),
    },
    { now },
  );
  assert.match(issued.code, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(issued.redirectUri, DEFAULT_MOBILE_REDIRECT_URIS[0]);

  const deepLink = buildMobileDeepLink(issued.redirectUri, issued.code, issued.state);
  assert.ok(deepLink.startsWith('lucky://auth/callback?code='));
  assert.ok(!deepLink.includes('session-token-abc'), '深链中不能出现长期会话 token');

  const exchanged = await exchangeMobileAuthCode(
    store,
    { code: issued.code, state: started.state, verifier: VERIFIER },
    { now },
  );
  assert.equal(exchanged.token, 'session-token-abc');
  assert.equal(exchanged.userId, 'user-1');
  assert.equal(exchanged.locale, 'th');
  assert.equal(exchanged.sessionExpiresAt, '2026-01-08T00:00:00.000Z');

  // 授权码只能换取一次
  await assert.rejects(
    () => exchangeMobileAuthCode(store, { code: issued.code, state: started.state, verifier: VERIFIER }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code',
  );
});

test('登录请求 state 只能消费一次，过期后失效', async () => {
  const store = createMemoryAuthStore();
  const now = new Date('2026-01-01T00:00:00Z');
  const started = await createMobileAuthRequest(store, startBody, { now });
  const params = { state: started.state, userId: 'u1', sessionToken: 'tok', sessionExpiresAt: new Date('2026-01-08T00:00:00Z') };

  await issueMobileAuthCode(store, params, { now });
  await assert.rejects(
    () => issueMobileAuthCode(store, params, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_state',
  );

  const second = await createMobileAuthRequest(store, startBody, { now });
  const later = new Date(now.getTime() + 10 * 60 * 1000 + 1);
  await assert.rejects(
    () => issueMobileAuthCode(store, { ...params, state: second.state }, { now: later }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_state',
  );
});

test('授权码过期、PKCE 错误或 state 不匹配时拒绝换取，且授权码被作废', async () => {
  const store = createMemoryAuthStore();
  const now = new Date('2026-01-01T00:00:00Z');
  const params = { userId: 'u1', sessionToken: 'tok', sessionExpiresAt: new Date('2026-01-08T00:00:00Z') };

  async function issueFresh() {
    const started = await createMobileAuthRequest(store, startBody, { now });
    const issued = await issueMobileAuthCode(store, { ...params, state: started.state }, { now });
    return { state: started.state, code: issued.code };
  }

  // PKCE verifier 与 challenge 不匹配
  const wrongPkce = await issueFresh();
  await assert.rejects(
    () => exchangeMobileAuthCode(store, { code: wrongPkce.code, state: wrongPkce.state, verifier: 'x'.repeat(50) }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_verifier',
  );
  // 即使随后用正确 verifier 也不能再用（先消费后校验）
  await assert.rejects(
    () => exchangeMobileAuthCode(store, { code: wrongPkce.code, state: wrongPkce.state, verifier: VERIFIER }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code',
  );

  // state 不匹配
  const wrongState = await issueFresh();
  await assert.rejects(
    () => exchangeMobileAuthCode(store, { code: wrongState.code, state: 'A'.repeat(43), verifier: VERIFIER }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_state',
  );

  // 授权码 2 分钟后过期
  const expired = await issueFresh();
  const afterExpiry = new Date(now.getTime() + 2 * 60 * 1000 + 1);
  await assert.rejects(
    () => exchangeMobileAuthCode(store, { code: expired.code, state: expired.state, verifier: VERIFIER }, { now: afterExpiry }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code',
  );
});

test('发起登录时校验回调地址、PKCE challenge 和语言', async () => {
  const store = createMemoryAuthStore();
  await assert.rejects(
    () => createMobileAuthRequest(store, { ...startBody, redirectUri: 'https://evil.example/cb' }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_redirect_uri',
  );
  await assert.rejects(
    () => createMobileAuthRequest(store, { ...startBody, redirectUri: 'lucky://evil/callback' }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_redirect_uri',
  );
  await assert.rejects(
    () => createMobileAuthRequest(store, { ...startBody, codeChallenge: 'short' }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code_challenge',
  );
  await assert.rejects(
    () => createMobileAuthRequest(store, { ...startBody, locale: 'fr' }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_locale',
  );
  await assert.rejects(
    () => createMobileAuthRequest(store, null),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_request',
  );

  // 环境变量可扩展白名单，默认仍拒绝未知地址
  const allowlist = parseRedirectAllowlist('myapp://auth/callback, extra://cb ');
  const started = await createMobileAuthRequest(
    store,
    { redirectUri: 'myapp://auth/callback', codeChallenge: CHALLENGE, locale: 'en' },
    { allowlist },
  );
  assert.equal(started.locale, 'en');
  assert.equal(parseRedirectAllowlist(undefined).length, 2);
});

test('sha256 与 PKCE 基础函数', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Base64Url('abc'), 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0');
  assert.equal(verifyPkceS256(VERIFIER, CHALLENGE), true);
  assert.equal(verifyPkceS256('short', CHALLENGE), false);
  assert.equal(verifyPkceS256(VERIFIER, 'not-a-challenge'), false);
});
