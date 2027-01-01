import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clientIpFromHeaders,
  FixedWindowRateLimiter,
  getCookieValue,
  isSameOriginWrite,
  parseCookieHeader,
  readJsonBodyLimited,
  readTextBodyLimited,
} from '../src/http-security.ts';

function streamBody(chunks: string[], headers: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const normalized = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    headers: { get: (name: string) => normalized.get(name.toLowerCase()) ?? null },
    body,
  };
}

test('请求体大小限制：Content-Length 超限返回 413，流式读取超限也返回 413', async () => {
  // 正常请求
  const ok = await readJsonBodyLimited(streamBody(['{"title":"ok"}'], { 'content-length': '14' }), 1024);
  assert.deepEqual(ok, { ok: true, body: { title: 'ok' } });

  // Content-Length 声明超过上限：不读取请求体直接 413
  const declaredTooLarge = await readJsonBodyLimited(streamBody(['{}'], { 'content-length': '999999' }), 1024);
  assert.deepEqual(declaredTooLarge, { ok: false, status: 413 });

  // 没有 Content-Length、流式累计超过上限：读取到超限立即取消并 413
  const streamedTooLarge = await readTextBodyLimited(streamBody(['a'.repeat(600), 'b'.repeat(600)]), 1024);
  assert.deepEqual(streamedTooLarge, { ok: false, reason: 'too_large' });

  // 非法 JSON 返回 400
  const invalidJson = await readJsonBodyLimited(streamBody(['{bad']), 1024);
  assert.deepEqual(invalidJson, { ok: false, status: 400 });

  // 非法 Content-Length 返回 400
  const badLength = await readJsonBodyLimited(streamBody(['{}'], { 'content-length': 'abc' }), 1024);
  assert.deepEqual(badLength, { ok: false, status: 400 });
});

test('同源写请求校验：只允许同源 Origin/Referer 或 Sec-Fetch-Site: same-origin', () => {
  const expected = 'https://lucky.example';
  const headers = (init: Record<string, string>) => new Headers(init);

  assert.equal(isSameOriginWrite('GET', headers({ origin: 'https://evil.example' }), expected), true);
  assert.equal(isSameOriginWrite('HEAD', headers({ origin: 'https://evil.example' }), expected), true);
  assert.equal(isSameOriginWrite('POST', headers({ origin: expected }), expected), true);
  assert.equal(isSameOriginWrite('DELETE', headers({ origin: 'https://lucky.example/' }), expected), true);
  assert.equal(isSameOriginWrite('POST', headers({ origin: 'https://evil.example' }), expected), false);
  assert.equal(isSameOriginWrite('POST', headers({ origin: 'null' }), expected), false);
  assert.equal(isSameOriginWrite('POST', headers({}), expected), false);
  assert.equal(isSameOriginWrite('POST', headers({ 'sec-fetch-site': 'same-origin' }), expected), true);
  assert.equal(isSameOriginWrite('POST', headers({ 'sec-fetch-site': 'cross-site' }), expected), false);
  assert.equal(isSameOriginWrite('POST', headers({ 'sec-fetch-site': 'same-site' }), expected), false);
  assert.equal(
    isSameOriginWrite('POST', headers({ referer: 'https://lucky.example/en/login/authorize?state=1' }), expected),
    true,
  );
  assert.equal(isSameOriginWrite('PUT', headers({ referer: 'https://evil.example/page' }), expected), false);
  assert.equal(isSameOriginWrite('POST', headers({ origin: expected }), 'not-a-url'), false);
});

test('Cookie 解析：支持空格、URL 编码与同名项优先取第一个值', () => {
  const header = 'foo=bar; lucky_mobile_auth=abc%2D123; empty=; flag';
  assert.equal(getCookieValue(header, 'lucky_mobile_auth'), 'abc-123');
  assert.equal(getCookieValue(header, 'foo'), 'bar');
  assert.equal(getCookieValue(header, 'empty'), '');
  assert.equal(getCookieValue(header, 'missing'), null);
  assert.equal(getCookieValue(null, 'foo'), null);
  assert.deepEqual(parseCookieHeader('a=1;b=2'), { a: '1', b: '2' });
});

test('限流器：同一 key 在时间窗内超过上限后拒绝并给出 Retry-After，窗口过后恢复', () => {
  const limiter = new FixedWindowRateLimiter(3, 60_000);
  const t0 = 1_000_000;
  assert.deepEqual(limiter.check('1.2.3.4', t0), { allowed: true, retryAfterSeconds: 0, remaining: 2 });
  assert.deepEqual(limiter.check('1.2.3.4', t0 + 1000), { allowed: true, retryAfterSeconds: 0, remaining: 1 });
  assert.deepEqual(limiter.check('1.2.3.4', t0 + 2000), { allowed: true, retryAfterSeconds: 0, remaining: 0 });
  const blocked = limiter.check('1.2.3.4', t0 + 3000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 57);
  // 其它 IP 不受影响
  assert.equal(limiter.check('5.6.7.8', t0 + 3000).allowed, true);
  // 窗口结束后重新计数
  assert.equal(limiter.check('1.2.3.4', t0 + 60_001).allowed, true);
});

test('限流容量耗尽时保护已有计数，过期后恢复接收新 key', () => {
  const limiter = new FixedWindowRateLimiter(2, 1000, 2);
  assert.equal(limiter.check('a', 1000).allowed, true);
  assert.equal(limiter.check('b', 1100).allowed, true);
  for (let i = 0; i < 5000; i += 1) {
    assert.deepEqual(limiter.check(`overflow-${i}`, 1200), { allowed: false, retryAfterSeconds: 1, remaining: 0 });
  }
  assert.equal(limiter.check('a', 1199).remaining, 0);
  assert.equal(limiter.check('a', 1999).allowed, false);
  assert.equal(limiter.check('c', 2000).allowed, true);
  assert.equal(limiter.check('d', 2100).allowed, true);
});

test('仅接受已验证代理写入的单个 IP，标准转发头无法改变限流 key', () => {
  const secret = 'a'.repeat(32);
  const headers = new Headers({
    'x-forwarded-for': '203.0.113.9, 10.0.0.1',
    'x-real-ip': '203.0.113.8',
    'x-lucky-client-ip': '203.0.113.7',
  });
  assert.equal(clientIpFromHeaders(headers, secret), 'unknown');
  headers.set('x-lucky-proxy-secret', secret);
  assert.equal(clientIpFromHeaders(headers), 'unknown');
  assert.equal(clientIpFromHeaders(headers, 'wrong'), 'unknown');
  assert.equal(clientIpFromHeaders(headers, 'b'.repeat(32)), 'unknown');
  assert.equal(clientIpFromHeaders(headers, secret), '203.0.113.7');
  headers.set('x-lucky-client-ip', '2001:0DB8:0:0:0::1');
  assert.equal(clientIpFromHeaders(headers, secret), '2001:db8::1');
  headers.set('x-lucky-client-ip', '::ffff:203.0.113.7');
  assert.equal(clientIpFromHeaders(headers, secret), '203.0.113.7');
  for (const ip of ['999.1.1.1', '0x7f000001', 'fe80::1%local', '203.0.113.7, 10.0.0.1', '[2001:db8::1]', '']) {
    headers.set('x-lucky-client-ip', ip);
    assert.equal(clientIpFromHeaders(headers, secret), 'unknown');
  }
});
