import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMobileDeepLink, isAllowedRedirectUri } from '../src/mobile-auth.ts';
import { parseMobileCallback } from '../src/mobile-callback.ts';

test('App and server agree on the complete registered URI, including its query', () => {
  const code = 'a'.repeat(43);
  const state = 'b'.repeat(43);
  for (const uri of ['lucky://auth/callback', 'lucky://auth/callback?', 'exp://host:8081/--/auth?locale=en&x=%2B']) {
    assert.equal(isAllowedRedirectUri(uri, [uri]), true);
    const target = buildMobileDeepLink(uri, code, state);
    assert.deepEqual(parseMobileCallback(target, uri), { code, state });
    for (const wrong of [
      target.replace('://', '://evil/'),
      target.replace('auth', 'auth-other'),
      target.replace('locale=en', 'locale=th'),
      target.replace('x=%2B', 'x=%2b'),
      `${target}&state=${state}`,
      `${target}&extra=1`,
      `${target}#fragment`,
      `${target}\n`,
    ]) {
      if (wrong !== target) assert.equal(parseMobileCallback(wrong, uri), null, wrong);
    }
  }
  for (const uri of ['lucky://auth/callback?%63ode=1', 'lucky://auth/callback?state=1', 'lucky://auth/callback#frag', 'lucky://auth/callback?x=%ZZ']) {
    assert.equal(isAllowedRedirectUri(uri, [uri]), false);
    assert.throws(() => buildMobileDeepLink(uri, code, state), { code: 'invalid_redirect_uri' });
  }
  assert.equal(isAllowedRedirectUri('lucky://auth/callback?extra=1'), false);
});
