import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withMigrationLock } from '../lib/migrate.ts';

function clientFor({ unlock = true, lockError, unlockError } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql) {
      if (sql.includes('pg_advisory_unlock')) {
        calls.push('unlock');
        if (unlockError) throw unlockError;
        return { rows: unlock === null ? [] : [{ unlocked: unlock }] };
      }
      calls.push('lock');
      if (lockError) throw lockError;
    },
    release(destroy) {
      calls.push(['release', destroy]);
    },
  };
}

test('migration always attempts unlock before returning the connection', async () => {
  const client = clientFor();
  const failure = new Error('migration failed');
  await assert.rejects(withMigrationLock(client, async () => {
    client.calls.push('migrate');
    throw failure;
  }), failure);
  assert.deepEqual(client.calls, ['lock', 'migrate', 'unlock', ['release', false]]);
});

test('unconfirmed unlock destroys the connection for false, missing rows, and exceptions', async () => {
  for (const client of [
    clientFor({ unlock: false }), clientFor({ unlock: null }), clientFor({ unlockError: new Error('query failed') }),
  ]) {
    await withMigrationLock(client, async () => {});
    assert.deepEqual(client.calls, ['lock', 'unlock', ['release', true]]);
  }
});

test('failed lock acquisition destroys the connection without running migrations', async () => {
  const failure = new Error('lock query failed');
  const client = clientFor({ lockError: failure });
  await assert.rejects(withMigrationLock(client, async () => assert.fail('migration ran')), failure);
  assert.deepEqual(client.calls, ['lock', ['release', true]]);
});
