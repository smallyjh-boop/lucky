/**
 * AUTO_MIGRATE=true 时自动创建或补齐账号相关的表，
 * 这样 NAS 测试版拉取新镜像重启后不需要手动迁移数据库。
 * 同时创建业务表（存盘、App 登录授权码），全部使用 IF NOT EXISTS 保证可重复执行。
 */
const APP_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS saved_readings (
  id text PRIMARY KEY,
  user_id text NOT NULL,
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
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  locale text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mobile_auth_requests_expires_idx ON mobile_auth_requests (expires_at);

CREATE TABLE IF NOT EXISTS mobile_auth_codes (
  id text PRIMARY KEY,
  code_hash text NOT NULL UNIQUE,
  state_hash text NOT NULL,
  user_id text NOT NULL,
  session_token text NOT NULL,
  session_expires_at timestamptz NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  locale text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mobile_auth_codes_expires_idx ON mobile_auth_codes (expires_at);
`;

export async function migrateOnStartup(): Promise<void> {
  if (process.env.AUTO_MIGRATE !== 'true' || !process.env.DATABASE_URL) return;
  const { getMigrations } = await import('better-auth/db/migration');
  const { auth } = await import('./auth');
  const { pool } = await import('./db');
  const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(auth.options);
  if (toBeCreated.length > 0 || toBeAdded.length > 0) {
    await runMigrations();
    console.log(`[migrate] 账号表已更新：新建 ${toBeCreated.length} 张表，补充 ${toBeAdded.length} 处字段`);
  }
  await pool.query(APP_TABLES_SQL);
}
