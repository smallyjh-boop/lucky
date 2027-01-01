/**
 * 网站共用的 PostgreSQL 连接池与 Drizzle 实例。
 * Better Auth 的账号表由 auth.ts 管理；业务表通过 @lucky/db 的 schema 访问。
 */
import { Pool } from 'pg';
import { createDb } from '@lucky/db';

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const db = createDb(pool);
