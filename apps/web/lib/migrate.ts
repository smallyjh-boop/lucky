/**
 * AUTO_MIGRATE=true 时自动创建或补齐账号相关的表，
 * 这样 NAS 测试版拉取新镜像重启后不需要手动迁移数据库。
 * 同时创建/升级业务表（存盘、App 登录授权与独立移动会话）与用户外键/索引，
 * 全部使用 IF NOT EXISTS / 幂等 ALTER 保证可重复执行；
 * 用 PostgreSQL advisory lock 串行化多副本同时启动时的迁移。
 */
import type { PoolClient } from 'pg';

const MIGRATION_LOCK_ID = 746251909;

const APP_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS saved_readings (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  payload jsonb NOT NULL,
  locale text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saved_readings_user_created_idx ON saved_readings (user_id, created_at);

CREATE TABLE IF NOT EXISTS mobile_auth_requests (
  id text PRIMARY KEY,
  state_hash text NOT NULL UNIQUE,
  browser_binding_hash text NOT NULL DEFAULT '',
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  locale text NOT NULL,
  device_info text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL,
  approved_at timestamptz,
  approved_by_user_id text REFERENCES "user"(id) ON DELETE CASCADE,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE mobile_auth_requests ADD COLUMN IF NOT EXISTS browser_binding_hash text NOT NULL DEFAULT '';
ALTER TABLE mobile_auth_requests ADD COLUMN IF NOT EXISTS device_info text NOT NULL DEFAULT '';
ALTER TABLE mobile_auth_requests ADD COLUMN IF NOT EXISTS approved_at timestamptz;
ALTER TABLE mobile_auth_requests ADD COLUMN IF NOT EXISTS approved_by_user_id text;
-- 旧版本（无浏览器事务绑定的待登录请求）直接作废
DELETE FROM mobile_auth_requests WHERE browser_binding_hash = '';
CREATE INDEX IF NOT EXISTS mobile_auth_requests_expires_idx ON mobile_auth_requests (expires_at);

CREATE TABLE IF NOT EXISTS mobile_auth_codes (
  id text PRIMARY KEY,
  code_hash text NOT NULL UNIQUE,
  state_hash text NOT NULL,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  device_info text NOT NULL DEFAULT '',
  approved_at timestamptz NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  locale text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- 升级旧表：移除 Web session token 明文相关列，改为独立移动会话
ALTER TABLE mobile_auth_codes DROP COLUMN IF EXISTS session_token;
ALTER TABLE mobile_auth_codes DROP COLUMN IF EXISTS session_expires_at;
ALTER TABLE mobile_auth_codes ADD COLUMN IF NOT EXISTS device_info text NOT NULL DEFAULT '';
ALTER TABLE mobile_auth_codes ADD COLUMN IF NOT EXISTS approved_at timestamptz;
DELETE FROM mobile_auth_codes WHERE approved_at IS NULL;
ALTER TABLE mobile_auth_codes ALTER COLUMN approved_at SET NOT NULL;
CREATE INDEX IF NOT EXISTS mobile_auth_codes_expires_idx ON mobile_auth_codes (expires_at);
CREATE INDEX IF NOT EXISTS mobile_auth_codes_state_idx ON mobile_auth_codes (state_hash);

CREATE TABLE IF NOT EXISTS mobile_sessions (
  id text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  device_info text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS mobile_sessions_user_idx ON mobile_sessions (user_id);
CREATE INDEX IF NOT EXISTS mobile_sessions_expires_idx ON mobile_sessions (expires_at);

-- 共享订阅与支付（Stripe）：用户 Customer 映射、订阅记录与 Webhook 事件幂等
CREATE TABLE IF NOT EXISTS billing_customers (
  user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  stripe_customer_id text,
  stripe_subscription_id text NOT NULL,
  price_id text,
  plan text NOT NULL DEFAULT 'pro',
  "interval" text,
  status text NOT NULL,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  last_event_created timestamptz,
  last_event_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_event_created timestamptz;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_event_id text;
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_stripe_subscription_uq ON subscriptions (stripe_subscription_id);
CREATE INDEX IF NOT EXISTS subscriptions_user_idx ON subscriptions (user_id);
CREATE INDEX IF NOT EXISTS subscriptions_customer_idx ON subscriptions (stripe_customer_id);

CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  event_id text PRIMARY KEY,
  type text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF to_regclass('"user"') IS NOT NULL THEN
    DELETE FROM saved_readings WHERE user_id NOT IN (SELECT id FROM "user");
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'saved_readings_user_id_fkey') THEN
      ALTER TABLE saved_readings
        ADD CONSTRAINT saved_readings_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    END IF;

    DELETE FROM mobile_auth_codes WHERE user_id NOT IN (SELECT id FROM "user");
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mobile_auth_codes_user_id_fkey') THEN
      ALTER TABLE mobile_auth_codes
        ADD CONSTRAINT mobile_auth_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    END IF;

    UPDATE mobile_auth_requests SET approved_by_user_id = NULL
      WHERE approved_by_user_id IS NOT NULL AND approved_by_user_id NOT IN (SELECT id FROM "user");
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mobile_auth_requests_approved_by_user_id_fkey') THEN
      ALTER TABLE mobile_auth_requests
        ADD CONSTRAINT mobile_auth_requests_approved_by_user_id_fkey
        FOREIGN KEY (approved_by_user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    END IF;

    DELETE FROM mobile_sessions WHERE user_id NOT IN (SELECT id FROM "user");
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mobile_sessions_user_id_fkey') THEN
      ALTER TABLE mobile_sessions
        ADD CONSTRAINT mobile_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    END IF;

    DELETE FROM subscriptions WHERE user_id NOT IN (SELECT id FROM "user");
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'subscriptions_user_id_fkey') THEN
      ALTER TABLE subscriptions
        ADD CONSTRAINT subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    END IF;

    DELETE FROM billing_customers WHERE user_id NOT IN (SELECT id FROM "user");
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'billing_customers_user_id_fkey') THEN
      ALTER TABLE billing_customers
        ADD CONSTRAINT billing_customers_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    END IF;
  END IF;
END $$;
`;

export async function migrateOnStartup(): Promise<void> {
  if (process.env.AUTO_MIGRATE !== 'true' || !process.env.DATABASE_URL) return;
  const { getMigrations } = await import('better-auth/db/migration');
  const { auth } = await import('./auth');
  const { pool } = await import('./db');

  await withMigrationLock(await pool.connect(), async (client) => {
    const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(auth.options);
    if (toBeCreated.length > 0 || toBeAdded.length > 0) {
      await runMigrations();
      console.log(`[migrate] 账号表已更新：新建 ${toBeCreated.length} 张表，补充 ${toBeAdded.length} 处字段`);
    }
    await client.query(APP_TABLES_SQL);
  });
}

type MigrationClient = Pick<PoolClient, 'query' | 'release'>;

export async function withMigrationLock(client: MigrationClient, migrate: (client: MigrationClient) => Promise<void>) {
  let locked = false;
  try {
    await client.query(`SELECT pg_advisory_lock(${MIGRATION_LOCK_ID})`);
    locked = true;

    await migrate(client);
  } finally {
    // A failed lock query can also leave ownership uncertain.
    let destroy = true;
    try {
      if (locked) {
        const result = await client.query<{ unlocked: boolean }>(
          `SELECT pg_advisory_unlock(${MIGRATION_LOCK_ID}) AS unlocked`,
        );
        destroy = result.rows[0]?.unlocked !== true;
      }
    } catch {
      // Destroy the session and preserve any existing migration failure.
    } finally {
      client.release(destroy);
    }
  }
}
