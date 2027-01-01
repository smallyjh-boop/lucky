import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { parseRedirectAllowlist, sha256Base64Url } from '@lucky/api/mobile-auth';
import { parseMobileCallback } from '@lucky/api/mobile-callback';

const base = new URL(process.argv[2] ?? 'http://localhost:3000');
const database = new URL(process.env.DATABASE_URL);
for (const url of [base, database]) {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Use isolated local smoke services');
}
const pool = new Pool({ connectionString: database.href });
const fixture = randomUUID();
const ids = [];
const [redirectUri] = parseRedirectAllowlist(process.env.MOBILE_AUTH_REDIRECT_URIS);

async function request(path, expected, { body, cookie, token, method, origin = base.origin, headers } = {}) {
  const response = await fetch(new URL(path, base), {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    redirect: 'manual',
    headers: {
      Origin: origin,
      ...(cookie && { Cookie: cookie }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && !(body instanceof URLSearchParams) && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body instanceof URLSearchParams || body === undefined ? body : JSON.stringify(body),
  });
  assert.equal(response.status, expected, `${method ?? 'request'} ${new URL(path, base).pathname}`);
  return response;
}

function responseCookie(response, prefix) {
  const header = response.headers.getSetCookie().find((value) => value.startsWith(prefix));
  assert.ok(header, `Expected cookie starting with ${prefix}`);
  return header.split(';', 1)[0];
}

async function signUp(label) {
  const response = await request('/api/auth/sign-up/email', 200, {
    body: { name: label, email: `${label}-${fixture}@example.com`, password: 'test-password-123' },
  });
  const { user } = await response.json();
  ids.push(user.id);
  return { id: user.id, cookie: responseCookie(response, 'better-auth.session_token=') };
}

async function mobileLogin(user, { redeem = true } = {}) {
  const verifier = randomUUID() + randomUUID();
  const start = await request('/api/mobile/auth/start', 200, {
    body: { redirectUri, locale: 'en', codeChallenge: sha256Base64Url(verifier), deviceInfo: 'CI smoke' },
  });
  const { loginUrl, state } = await start.json();
  assert.equal(new URL(loginUrl).origin, base.origin);
  const bind = await request(loginUrl, 302, { cookie: user.cookie });
  const cookie = `${user.cookie}; ${responseCookie(bind, 'lucky_mobile_auth=')}`;
  const consent = await request(`/en/login/authorize?state=${state}`, 200, { cookie });
  const html = await consent.text();
  const csrf = /name="csrf" value="([a-f0-9]{64})"/.exec(html)?.[1];
  assert.ok(csrf, 'Consent form has a CSRF token');
  const body = new URLSearchParams({ state, csrf });
  await request('/api/mobile/auth/complete', 403, { cookie, body, origin: 'https://example.invalid' });
  await request('/api/mobile/auth/complete', 400, { cookie: user.cookie, body });
  const completed = await request('/api/mobile/auth/complete', 303, { cookie, body });
  const callback = parseMobileCallback(completed.headers.get('location'), redirectUri);
  assert.equal(callback?.state, state);
  if (!redeem) return;
  const exchange = { ...callback, verifier };
  const session = await request('/api/mobile/auth/exchange', 200, { body: exchange });
  const { token } = await session.json();
  await request('/api/mobile/auth/exchange', 400, { body: exchange });
  return token;
}

async function assertWebSession(user) {
  const session = await request('/api/auth/get-session', 200, { cookie: user.cookie });
  assert.equal((await session.json()).user.id, user.id);
}

try {
  const a = await signUp('owner');
  const b = await signUp('other');
  await assertWebSession(a);
  await assertWebSession(b);
  const firstToken = await mobileLogin(a);
  const secondToken = await mobileLogin(a);
  assert.ok(firstToken && secondToken);
  assert.notEqual(firstToken, secondToken);
  await mobileLogin(a, { redeem: false });

  const input = { kind: 'bazi', title: 'Mobile reading', locale: 'en', payload: { test: true } };
  const saved = await request('/api/readings', 201, { token: firstToken, body: input });
  const { reading } = await saved.json();
  const path = `/api/readings/${reading.id}`;
  await request(path, 200, { cookie: a.cookie });
  await request(path, 404, { cookie: b.cookie });
  await request(path, 404, { cookie: b.cookie, method: 'DELETE' });
  await request('/api/readings', 401, { cookie: a.cookie, token: 'invalid' });
  await request('/api/readings', 403, { cookie: a.cookie, body: input, origin: 'https://example.invalid' });

  // All timestamps tie, including across the first-page boundary.
  await pool.query(
    `INSERT INTO saved_readings (id, user_id, kind, title, locale, payload, created_at)
     SELECT $2 || '-' || lpad(n::text, 2, '0'), $1, 'bazi', 'Tied reading', 'en', '{}', '2026-01-01'
     FROM generate_series(1, 21) AS n`,
    [a.id, fixture],
  );
  await pool.query("UPDATE saved_readings SET created_at = '2026-01-01' WHERE id = $1", [reading.id]);
  const first = await (await request('/api/readings', 200, { cookie: a.cookie })).json();
  assert.equal(first.readings.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 20);
  const me = await request('/en/me', 200, { cookie: a.cookie });
  assert.match(await me.text(), /Load more/);
  const last = await (await request(`/api/readings?offset=${first.nextOffset}`, 200, { token: firstToken })).json();
  assert.equal(last.hasMore, false);
  assert.equal(last.nextOffset, null);
  const { rows } = await pool.query('SELECT id FROM saved_readings WHERE user_id = $1 ORDER BY created_at DESC, id DESC', [a.id]);
  assert.equal(rows.length, 22);
  assert.deepEqual([...first.readings, ...last.readings].map((item) => item.id), rows.map((row) => row.id));

  await pool.query('ALTER TABLE mobile_sessions ADD CONSTRAINT smoke_no_revocation CHECK (revoked_at IS NULL) NOT VALID');
  try {
    await request('/api/mobile/auth/sign-out', 500, { method: 'POST', token: firstToken });
    await request('/api/mobile/auth/session', 200, { token: firstToken });
    await assertWebSession(a);
  } finally {
    await pool.query('ALTER TABLE mobile_sessions DROP CONSTRAINT smoke_no_revocation');
  }
  await request('/api/mobile/auth/sign-out', 200, { method: 'POST', token: firstToken, cookie: a.cookie });
  await request('/api/mobile/auth/sign-out', 200, { method: 'POST', token: firstToken });
  await request('/api/mobile/auth/session', 401, { token: firstToken });
  await request('/api/mobile/auth/session', 200, { token: secondToken });
  await assertWebSession(a);
  await assertWebSession(b);
  await request('/api/auth/sign-out', 200, { method: 'POST', cookie: a.cookie });
  const signedOut = await request('/api/auth/get-session', 200, { cookie: a.cookie });
  assert.equal(await signedOut.json(), null);
  await request('/api/mobile/auth/session', 200, { token: secondToken });

  const related = [
    ['saved_readings', 'user_id'],
    ['mobile_auth_requests', 'approved_by_user_id'],
    ['mobile_auth_codes', 'user_id'],
    ['mobile_sessions', 'user_id'],
  ];
  for (const [table, column] of related) {
    const result = await pool.query(`SELECT 1 FROM ${table} WHERE ${column} = $1 LIMIT 1`, [a.id]);
    assert.equal(result.rowCount, 1, table);
  }
  await pool.query('DELETE FROM "user" WHERE id = $1', [a.id]);
  for (const [table, column] of related) {
    const result = await pool.query(`SELECT 1 FROM ${table} WHERE ${column} = $1 LIMIT 1`, [a.id]);
    assert.equal(result.rowCount, 0, table);
  }
  await request('/api/mobile/auth/session', 401, { token: secondToken });
  await assertWebSession(b);
  const { rowCount } = await pool.query(
    "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = 746251909",
  );
  assert.equal(rowCount, 0, 'Startup migration released its advisory lock');

  const startPath = '/api/mobile/auth/start';
  for (let i = 1; i <= 7; i += 1) {
    await request(startPath, 400, { body: {}, headers: { 'X-Forwarded-For': `192.0.2.${i}` } });
  }
  const blocked = await request(startPath, 429, { body: {}, headers: { 'X-Real-IP': '192.0.2.100' } });
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  const proxySecret = process.env.MOBILE_AUTH_TRUSTED_PROXY_SECRET;
  if (proxySecret) {
    const headers = { 'X-Lucky-Client-IP': '192.0.2.200', 'X-Lucky-Proxy-Secret': 'incorrect' };
    await request(startPath, 429, { body: {}, headers });
    await request(startPath, 400, { body: {}, headers: { ...headers, 'X-Lucky-Proxy-Secret': proxySecret } });
  }
  console.log('Mobile auth, Web session isolation, pagination and migration smoke passed');
} finally {
  try {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [ids]);
  } finally {
    await pool.end();
  }
}
