import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const session = JSON.stringify({ token: 'test-token', expiresAt: '2099-01-01', user: { id: 'test-user' } });
const secureStore = { stored: session, readError: null, deleteError: null };
globalThis.luckyTestSecureStore = secureStore;

const stubs = new Map([
  ['expo-constants', 'export default {}'],
  ['expo-crypto', ''],
  ['expo-secure-store', `
    export async function getItemAsync() {
      const store = globalThis.luckyTestSecureStore;
      if (store.readError) throw store.readError;
      return store.stored;
    }
    export async function deleteItemAsync() {
      const store = globalThis.luckyTestSecureStore;
      if (store.deleteError) throw store.deleteError;
      store.stored = null;
    }
  `],
  ['expo-web-browser', ''],
  ['react-native', 'export const Platform = { OS: "android" }'],
  ['./i18n', 'export const API_URL = "https://lucky.example"'],
]);
const authModule = new URL('../lib/auth.ts', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === authModule.href && stubs.has(specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(stubs.get(specifier))}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { signOut } = await import(authModule.href);
hooks.deregister();

test('signOut keeps local credentials through network, server, and invalid response failures', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://lucky.example/api/mobile/auth/sign-out');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    throw new Error('offline');
  });
  await assert.rejects(signOut, /offline/);
  assert.equal(secureStore.stored, session);
  fetch.mock.mockImplementation(async () => Response.json({ error: 'server_error' }, { status: 500 }));
  await assert.rejects(signOut, /logout_failed/);
  assert.equal(secureStore.stored, session);
  fetch.mock.mockImplementation(async () => Response.json({ ok: false }));
  await assert.rejects(signOut, /logout_failed/);
  assert.equal(secureStore.stored, session);
  fetch.mock.mockImplementation(async () => Response.json({ ok: true }));
  secureStore.deleteError = new Error('storage unavailable');
  await assert.rejects(signOut, /storage unavailable/);
  assert.equal(secureStore.stored, session);
  secureStore.deleteError = null;
  await signOut();
  assert.equal(secureStore.stored, null);
});
