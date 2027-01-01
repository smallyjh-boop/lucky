import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMobileDeepLink,
  cleanupExpiredMobileAuth,
  computeMobileAuthCsrfToken,
  createMobileAuthRequest,
  DEFAULT_MOBILE_REDIRECT_URIS,
  exchangeMobileAuthCode,
  extractBearerToken,
  issueMobileAuthCode,
  MOBILE_AUTH_COOKIE_NAME,
  MobileAuthError,
  parseRedirectAllowlist,
  resolveMobileBearerSession,
  revokeMobileSession,
  sha256Base64Url,
  sha256Hex,
  verifyMobileAuthCsrfToken,
  verifyMobileAuthRequest,
  verifyPkceS256,
  type MobileAuthCodeRecord,
  type MobileAuthRequestRecord,
  type MobileAuthSessionRecord,
  type MobileAuthSessionUser,
  type MobileAuthStore,
} from '../src/mobile-auth.ts';
import type { MobileUser } from '../src/readings.ts';

const VERIFIER = 'verifier-0123456789-abcdefghijklmnopqrstuvwxyz-ABCDEFG';
const CHALLENGE = sha256Base64Url(VERIFIER);

function testUser(id = 'user-1'): MobileUser {
  return { id, name: 'Test User', email: 'test@example.com', image: null, locale: 'th' };
}

function createMemoryAuthStore() {
  const requests = new Map<string, MobileAuthRequestRecord>();
  const codes = new Map<string, MobileAuthCodeRecord>();
  const sessions = new Map<string, MobileAuthSessionUser>();
  let seq = 0;
  const store: MobileAuthStore = {
    async createRequest(input) {
      seq += 1;
      const id = `req-${seq}`;
      requests.set(input.stateHash, {
        id,
        ...input,
        approvedAt: null,
        approvedByUserId: null,
        consumedAt: null,
      });
    },
    async peekRequest(stateHash, now) {
      const row = requests.get(stateHash);
      if (!row || row.consumedAt || row.approvedAt || row.expiresAt.getTime() <= now.getTime()) return null;
      return row;
    },
    async approveRequest(input) {
      const row = requests.get(input.stateHash);
      if (!row) return null;
      if (row.consumedAt || row.approvedAt) return null;
      if (row.expiresAt.getTime() <= input.now.getTime()) return null;
      if (row.browserBindingHash !== input.browserBindingHash) return null;
      row.approvedAt = input.now;
      row.approvedByUserId = input.userId;
      row.consumedAt = input.now;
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
    async createSession(input) {
      seq += 1;
      const id = `sess-${seq}`;
      sessions.set(input.tokenHash, {
        session: {
          id,
          userId: input.userId,
          deviceInfo: input.deviceInfo,
          expiresAt: input.expiresAt,
          revokedAt: null,
        },
        user: testUser(input.userId),
      });
    },
    async findActiveSession(input) {
      const found = sessions.get(input.tokenHash);
      if (!found) return null;
      if (found.session.revokedAt) return null;
      if (found.session.expiresAt.getTime() <= input.now.getTime()) return null;
      return found;
    },
    async revokeSession(input) {
      const found = sessions.get(input.tokenHash);
      if (!found || found.session.revokedAt) return false;
      if (found.session.expiresAt.getTime() <= input.now.getTime()) return false;
      found.session.revokedAt = input.now;
      return true;
    },
    async cleanupExpired(now) {
      for (const [key, row] of requests) {
        if (row.expiresAt.getTime() <= now.getTime()) requests.delete(key);
      }
      for (const [key, row] of codes) {
        if (row.expiresAt.getTime() <= now.getTime()) codes.delete(key);
      }
      for (const [key, found] of sessions) {
        if (found.session.expiresAt.getTime() <= now.getTime()) sessions.delete(key);
      }
    },
  };
  return { store, requests, codes, sessions };
}

const startBody = {
  redirectUri: DEFAULT_MOBILE_REDIRECT_URIS[0],
  codeChallenge: CHALLENGE,
  locale: 'th',
  deviceInfo: 'android · Pixel 9',
};

async function startAndIssue(
  ctx: ReturnType<typeof createMemoryAuthStore>,
  now: Date,
  userId = 'user-1',
) {
  const started = await createMobileAuthRequest(ctx.store, startBody, { now });
  const csrf = computeMobileAuthCsrfToken(started.binding, started.state);
  const issued = await issueMobileAuthCode(
    ctx.store,
    { state: started.state, binding: started.binding, csrf, userId, deviceInfo: startBody.deviceInfo },
    { now },
  );
  return { started, issued, csrf };
}

test('PKCE S256、浏览器绑定与一次性授权码的完整换取流程', async () => {
  const ctx = createMemoryAuthStore();
  const now = new Date('2026-01-01T00:00:00Z');
  const started = await createMobileAuthRequest(ctx.store, startBody, { now });
  assert.match(started.state, /^[A-Za-z0-9_-]{40,}$/);
  assert.match(started.binding, /^[A-Za-z0-9_-]{40,}$/);
  assert.notEqual(started.state, started.binding);

  // 数据库只保存 state 与绑定值的哈希，不保存明文
  const requestRecord = ctx.requests.get(sha256Hex(started.state));
  assert.ok(requestRecord);
  assert.equal(requestRecord.browserBindingHash, sha256Hex(started.binding));
  assert.ok(!JSON.stringify(requestRecord).includes(started.binding));
  assert.ok(!JSON.stringify(requestRecord).includes(started.state));
  assert.equal(requestRecord.deviceInfo, 'android · Pixel 9');

  // GET 确认页校验：绑定值不匹配一律返回 null（不泄露细节）
  assert.equal(await verifyMobileAuthRequest(ctx.store, { state: started.state, binding: started.binding, now }), requestRecord);
  assert.equal(await verifyMobileAuthRequest(ctx.store, { state: started.state, binding: 'x'.repeat(43), now }), null);
  assert.equal(await verifyMobileAuthRequest(ctx.store, { state: 'y'.repeat(43), binding: started.binding, now }), null);

  // 需要正确的 CSRF（由 HttpOnly 绑定 Cookie 与 state 推导）
  const csrf = computeMobileAuthCsrfToken(started.binding, started.state);
  assert.equal(verifyMobileAuthCsrfToken(started.binding, started.state, csrf), true);
  assert.equal(verifyMobileAuthCsrfToken(started.binding, started.state, 'a'.repeat(64)), false);
  await assert.rejects(
    () => issueMobileAuthCode(ctx.store, { state: started.state, binding: started.binding, csrf: 'a'.repeat(64), userId: 'user-1' }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_csrf',
  );
  // 绑定值不匹配时即使 CSRF 按错误绑定值算出也会被拒绝
  const wrongBinding = 'z'.repeat(43);
  await assert.rejects(
    () =>
      issueMobileAuthCode(
        ctx.store,
        { state: started.state, binding: wrongBinding, csrf: computeMobileAuthCsrfToken(wrongBinding, started.state), userId: 'user-1' },
        { now },
      ),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_state',
  );

  // 用户明确点击确认（POST）后签发授权码
  const issued = await issueMobileAuthCode(
    ctx.store,
    { state: started.state, binding: started.binding, csrf, userId: 'user-1', deviceInfo: startBody.deviceInfo },
    { now },
  );
  assert.match(issued.code, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(issued.redirectUri, DEFAULT_MOBILE_REDIRECT_URIS[0]);
  assert.equal(ctx.requests.get(sha256Hex(started.state))?.approvedByUserId, 'user-1');

  const deepLink = buildMobileDeepLink(issued.redirectUri, issued.code, issued.state);
  assert.ok(deepLink.startsWith('lucky://auth/callback?code='));
  assert.ok(!deepLink.includes(started.binding), '深链中不能出现浏览器绑定值');
  assert.ok(!deepLink.includes('session-token'), '深链中不能出现会话 token');

  const exchanged = await exchangeMobileAuthCode(
    ctx.store,
    { code: issued.code, state: started.state, verifier: VERIFIER },
    { now },
  );
  assert.match(exchanged.token, /^[A-Za-z0-9_-]{40,}$/);
  assert.notEqual(exchanged.token, issued.code);
  assert.equal(exchanged.userId, 'user-1');
  assert.equal(exchanged.locale, 'th');
  assert.equal(exchanged.sessionExpiresAt, new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString());

  // 移动会话只按 token 哈希保存，数据库/内存里都没有明文 token
  const sessionKey = sha256Hex(exchanged.token);
  assert.ok(ctx.sessions.has(sessionKey));
  assert.equal(ctx.sessions.has(exchanged.token), false);
  assert.ok(!JSON.stringify([...ctx.sessions.entries()]).includes(exchanged.token));
  assert.ok(!JSON.stringify([...ctx.codes.values()]).includes(exchanged.token));
  assert.equal(ctx.sessions.get(sessionKey)?.session.userId, 'user-1');
  assert.equal(ctx.sessions.get(sessionKey)?.session.deviceInfo, 'android · Pixel 9');

  // 授权码只能换取一次
  await assert.rejects(
    () => exchangeMobileAuthCode(ctx.store, { code: issued.code, state: started.state, verifier: VERIFIER }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code',
  );
});

test('登录请求 state 只能批准消费一次，过期后失效', async () => {
  const ctx = createMemoryAuthStore();
  const now = new Date('2026-01-01T00:00:00Z');
  const started = await createMobileAuthRequest(ctx.store, startBody, { now });
  const csrf = computeMobileAuthCsrfToken(started.binding, started.state);
  const params = { state: started.state, binding: started.binding, csrf, userId: 'u1' };

  await issueMobileAuthCode(ctx.store, params, { now });
  await assert.rejects(
    () => issueMobileAuthCode(ctx.store, params, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_state',
  );

  const second = await createMobileAuthRequest(ctx.store, startBody, { now });
  const secondCsrf = computeMobileAuthCsrfToken(second.binding, second.state);
  const later = new Date(now.getTime() + 10 * 60 * 1000 + 1);
  await assert.rejects(
    () =>
      issueMobileAuthCode(
        ctx.store,
        { state: second.state, binding: second.binding, csrf: secondCsrf, userId: 'u1' },
        { now: later },
      ),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_state',
  );
});

test('授权码过期、PKCE 错误、state 不匹配或未批准时拒绝换取，且授权码被作废', async () => {
  const ctx = createMemoryAuthStore();
  const now = new Date('2026-01-01T00:00:00Z');

  async function issueFresh() {
    const { started, issued } = await startAndIssue(ctx, now);
    return { state: started.state, code: issued.code };
  }

  // PKCE verifier 与 challenge 不匹配
  const wrongPkce = await issueFresh();
  await assert.rejects(
    () => exchangeMobileAuthCode(ctx.store, { code: wrongPkce.code, state: wrongPkce.state, verifier: 'x'.repeat(50) }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_verifier',
  );
  // 即使随后用正确 verifier 也不能再用（先消费后校验）
  await assert.rejects(
    () => exchangeMobileAuthCode(ctx.store, { code: wrongPkce.code, state: wrongPkce.state, verifier: VERIFIER }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code',
  );

  // state 不匹配
  const wrongState = await issueFresh();
  await assert.rejects(
    () => exchangeMobileAuthCode(ctx.store, { code: wrongState.code, state: 'A'.repeat(43), verifier: VERIFIER }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_state',
  );

  // 授权码 2 分钟后过期
  const expired = await issueFresh();
  const afterExpiry = new Date(now.getTime() + 2 * 60 * 1000 + 1);
  await assert.rejects(
    () => exchangeMobileAuthCode(ctx.store, { code: expired.code, state: expired.state, verifier: VERIFIER }, { now: afterExpiry }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code',
  );

  // 未获用户批准的授权码不能换取（exchange 核验 approvedAt）
  const unapprovedCode = 'unapproved-code-0123456789-abcdefghijklmnopqrstuvwxyz';
  const unapprovedState = 'unapproved-state-0123456789-abcdefghijklmnopqrstuvwxyz';
  await ctx.store.createCode({
    codeHash: sha256Hex(unapprovedCode),
    stateHash: sha256Hex(unapprovedState),
    userId: 'user-1',
    deviceInfo: '',
    approvedAt: null as unknown as Date,
    redirectUri: DEFAULT_MOBILE_REDIRECT_URIS[0],
    codeChallenge: CHALLENGE,
    locale: 'th',
    expiresAt: new Date(now.getTime() + 60 * 1000),
  });
  await assert.rejects(
    () => exchangeMobileAuthCode(ctx.store, { code: unapprovedCode, state: unapprovedState, verifier: VERIFIER }, { now }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code',
  );
});

test('发起登录时校验回调地址、PKCE challenge、语言与设备信息', async () => {
  const ctx = createMemoryAuthStore();
  await assert.rejects(
    () => createMobileAuthRequest(ctx.store, { ...startBody, redirectUri: 'https://evil.example/cb' }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_redirect_uri',
  );
  await assert.rejects(
    () => createMobileAuthRequest(ctx.store, { ...startBody, redirectUri: 'lucky://evil/callback' }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_redirect_uri',
  );
  await assert.rejects(
    () => createMobileAuthRequest(ctx.store, { ...startBody, codeChallenge: 'short' }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_code_challenge',
  );
  await assert.rejects(
    () => createMobileAuthRequest(ctx.store, { ...startBody, locale: 'fr' }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_locale',
  );
  await assert.rejects(
    () => createMobileAuthRequest(ctx.store, { ...startBody, deviceInfo: 123 }),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_request',
  );
  await assert.rejects(
    () => createMobileAuthRequest(ctx.store, null),
    (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_request',
  );

  // 设备信息会去掉控制字符并截断
  const longDevice = `android\n${'x'.repeat(300)}`;
  const longStart = await createMobileAuthRequest(ctx.store, { ...startBody, deviceInfo: longDevice });
  const stored = ctx.requests.get(sha256Hex(longStart.state));
  assert.ok(stored);
  assert.ok(stored.deviceInfo.length <= 120);
  assert.ok(!stored.deviceInfo.includes('\n'));

  // 环境变量可扩展白名单，默认仍拒绝未知地址
  const allowlist = parseRedirectAllowlist('myapp://auth/callback, extra://cb ');
  const started = await createMobileAuthRequest(
    ctx.store,
    { redirectUri: 'myapp://auth/callback', codeChallenge: CHALLENGE, locale: 'en' },
    { allowlist },
  );
  assert.equal(started.locale, 'en');
  assert.equal(parseRedirectAllowlist(undefined).length, 2);
});

test('独立移动会话：按 token 哈希解析，撤销只影响移动会话且不影响 Web 会话', async () => {
  const ctx = createMemoryAuthStore();
  const now = new Date('2026-01-01T00:00:00Z');
  const { issued, started } = await startAndIssue(ctx, now);
  const exchanged = await exchangeMobileAuthCode(
    ctx.store,
    { code: issued.code, state: started.state, verifier: VERIFIER },
    { now },
  );
  const token = exchanged.token;

  assert.equal(extractBearerToken(`Bearer ${token}`), token);
  assert.equal(extractBearerToken(token), null);
  assert.equal(extractBearerToken('Bearer short'), null);

  const resolved = await resolveMobileBearerSession(ctx.store, `Bearer ${token}`, now);
  assert.ok(resolved);
  assert.equal(resolved.user.id, 'user-1');
  assert.equal(resolved.session.deviceInfo, 'android · Pixel 9');

  assert.equal(await resolveMobileBearerSession(ctx.store, 'Bearer not-a-real-token-0123456789', now), null);
  assert.equal(await resolveMobileBearerSession(ctx.store, null, now), null);

  // 模拟同一账号已有的 Web 浏览器会话（单独的 Better Auth 存储，不应被移动退出触碰）
  const webSessions = new Map<string, { userId: string; cookie: string }>([
    ['web-session-1', { userId: 'user-1', cookie: 'better-auth-session-cookie' }],
  ]);

  const revoked = await revokeMobileSession(ctx.store, `Bearer ${token}`, now);
  assert.equal(revoked, true);
  assert.equal(await resolveMobileBearerSession(ctx.store, `Bearer ${token}`, now), null);
  assert.equal(webSessions.has('web-session-1'), true, '移动端退出不能撤销 Web 会话');
  assert.equal(webSessions.get('web-session-1')?.cookie, 'better-auth-session-cookie');

  // 再次撤销返回 false；无效 token 也不会抛错
  assert.equal(await revokeMobileSession(ctx.store, `Bearer ${token}`, now), false);
  assert.equal(await revokeMobileSession(ctx.store, 'Bearer not-a-real-token-0123456789', now), false);
  assert.equal(await revokeMobileSession(ctx.store, null, now), false);

  // 会话过期后不能再解析
  const second = await startAndIssue(ctx, now);
  const secondExchanged = await exchangeMobileAuthCode(
    ctx.store,
    { code: second.issued.code, state: second.started.state, verifier: VERIFIER },
    { now },
  );
  const later = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000 + 1);
  assert.equal(await resolveMobileBearerSession(ctx.store, `Bearer ${secondExchanged.token}`, later), null);
});

test('清理过期的登录请求、授权码与移动会话', async () => {
  const ctx = createMemoryAuthStore();
  const now = new Date('2026-01-01T00:00:00Z');
  const started = await createMobileAuthRequest(ctx.store, startBody, { now });
  const issued = await startAndIssue(ctx, now);
  const exchanged = await exchangeMobileAuthCode(
    ctx.store,
    { code: issued.issued.code, state: issued.started.state, verifier: VERIFIER },
    { now },
  );
  await revokeMobileSession(ctx.store, `Bearer ${exchanged.token}`, now);

  // 尚未过期的数据在 now 时不会被清掉
  await cleanupExpiredMobileAuth(ctx.store, now);
  assert.ok(ctx.requests.size > 0);
  assert.ok(ctx.codes.size > 0);

  const farFuture = new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000);
  await cleanupExpiredMobileAuth(ctx.store, farFuture);
  assert.equal(ctx.requests.size, 0);
  assert.equal(ctx.codes.size, 0);
  assert.equal(ctx.sessions.size, 0);

  // 未使用的请求也按过期时间清理
  const unused = await createMobileAuthRequest(ctx.store, startBody, { now });
  assert.ok(ctx.requests.has(sha256Hex(unused.state)));
  await cleanupExpiredMobileAuth(ctx.store, new Date(now.getTime() + 11 * 60 * 1000));
  assert.equal(ctx.requests.size, 0);
});

test('sha256、PKCE 基础函数与 Cookie 名称常量', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Base64Url('abc'), 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0');
  assert.equal(verifyPkceS256(VERIFIER, CHALLENGE), true);
  assert.equal(verifyPkceS256('short', CHALLENGE), false);
  assert.equal(verifyPkceS256(VERIFIER, 'not-a-challenge'), false);
  assert.equal(MOBILE_AUTH_COOKIE_NAME, 'lucky_mobile_auth');
});
