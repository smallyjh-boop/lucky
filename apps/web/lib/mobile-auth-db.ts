/** App 端登录授权请求/授权码/独立移动会话的 Drizzle / PostgreSQL 实现 */
import { and, eq, gt, isNull, lte } from 'drizzle-orm';
import { schema } from '@lucky/db';
import type {
  MobileAuthCodeRecord,
  MobileAuthRequestRecord,
  MobileAuthSessionUser,
  MobileAuthStore,
} from '@lucky/api/mobile-auth';
import type { SupportedLocale } from '@lucky/api';
import { db, pool } from './db';

type RequestRow = typeof schema.mobileAuthRequests.$inferSelect;
type CodeRow = typeof schema.mobileAuthCodes.$inferSelect;

function toRequestRecord(row: RequestRow): MobileAuthRequestRecord {
  return {
    id: row.id,
    stateHash: row.stateHash,
    browserBindingHash: row.browserBindingHash,
    redirectUri: row.redirectUri,
    codeChallenge: row.codeChallenge,
    locale: row.locale as SupportedLocale,
    deviceInfo: row.deviceInfo,
    expiresAt: row.expiresAt,
    approvedAt: row.approvedAt,
    approvedByUserId: row.approvedByUserId,
    consumedAt: row.consumedAt,
  };
}

function toCodeRecord(row: CodeRow): MobileAuthCodeRecord {
  return {
    id: row.id,
    codeHash: row.codeHash,
    stateHash: row.stateHash,
    userId: row.userId,
    deviceInfo: row.deviceInfo,
    approvedAt: row.approvedAt,
    redirectUri: row.redirectUri,
    codeChallenge: row.codeChallenge,
    locale: row.locale as SupportedLocale,
    expiresAt: row.expiresAt,
    consumedAt: row.consumedAt,
  };
}

interface SessionUserRow {
  id: string;
  user_id: string;
  device_info: string;
  expires_at: Date;
  revoked_at: Date | null;
  name: string;
  email: string;
  image: string | null;
  locale: string | null;
}

export const mobileAuthStore: MobileAuthStore = {
  async createRequest(input) {
    await db.insert(schema.mobileAuthRequests).values({
      stateHash: input.stateHash,
      browserBindingHash: input.browserBindingHash,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      locale: input.locale,
      deviceInfo: input.deviceInfo,
      expiresAt: input.expiresAt,
    });
  },

  async peekRequest(stateHash, now) {
    const rows = await db
      .select()
      .from(schema.mobileAuthRequests)
      .where(
        and(
          eq(schema.mobileAuthRequests.stateHash, stateHash),
          isNull(schema.mobileAuthRequests.consumedAt),
          isNull(schema.mobileAuthRequests.approvedAt),
          gt(schema.mobileAuthRequests.expiresAt, now),
        ),
      )
      .limit(1);
    return rows[0] ? toRequestRecord(rows[0]) : null;
  },

  async approveRequest(input) {
    const rows = await db
      .update(schema.mobileAuthRequests)
      .set({
        approvedAt: input.now,
        approvedByUserId: input.userId,
        consumedAt: input.now,
      })
      .where(
        and(
          eq(schema.mobileAuthRequests.stateHash, input.stateHash),
          eq(schema.mobileAuthRequests.browserBindingHash, input.browserBindingHash),
          isNull(schema.mobileAuthRequests.consumedAt),
          isNull(schema.mobileAuthRequests.approvedAt),
          gt(schema.mobileAuthRequests.expiresAt, input.now),
        ),
      )
      .returning();
    return rows[0] ? toRequestRecord(rows[0]) : null;
  },

  async createCode(input) {
    await db.insert(schema.mobileAuthCodes).values({
      codeHash: input.codeHash,
      stateHash: input.stateHash,
      userId: input.userId,
      deviceInfo: input.deviceInfo,
      approvedAt: input.approvedAt,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      locale: input.locale,
      expiresAt: input.expiresAt,
    });
  },

  async consumeCode(codeHash, now) {
    const rows = await db
      .update(schema.mobileAuthCodes)
      .set({ consumedAt: now })
      .where(
        and(
          eq(schema.mobileAuthCodes.codeHash, codeHash),
          isNull(schema.mobileAuthCodes.consumedAt),
          gt(schema.mobileAuthCodes.expiresAt, now),
        ),
      )
      .returning();
    return rows[0] ? toCodeRecord(rows[0]) : null;
  },

  async createSession(input) {
    await db.insert(schema.mobileSessions).values({
      tokenHash: input.tokenHash,
      userId: input.userId,
      deviceInfo: input.deviceInfo,
      expiresAt: input.expiresAt,
    });
  },

  async findActiveSession(input) {
    const { rows } = await pool.query<SessionUserRow>(
      `SELECT s.id, s.user_id, s.device_info, s.expires_at, s.revoked_at,
              u.name, u.email, u.image, u.locale
         FROM mobile_sessions s
         JOIN "user" u ON u.id = s.user_id
        WHERE s.token_hash = $1
          AND s.revoked_at IS NULL
          AND s.expires_at > $2
        LIMIT 1`,
      [input.tokenHash, input.now],
    );
    const row = rows[0];
    if (!row) return null;
    const result: MobileAuthSessionUser = {
      session: {
        id: row.id,
        userId: row.user_id,
        deviceInfo: row.device_info,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
      },
      user: {
        id: row.user_id,
        name: row.name,
        email: row.email,
        image: row.image ?? null,
        locale: row.locale && row.locale.length > 0 ? row.locale : 'th',
      },
    };
    return result;
  },

  async revokeSession(input) {
    const rows = await db
      .update(schema.mobileSessions)
      .set({ revokedAt: input.now })
      .where(
        and(
          eq(schema.mobileSessions.tokenHash, input.tokenHash),
          isNull(schema.mobileSessions.revokedAt),
          gt(schema.mobileSessions.expiresAt, input.now),
        ),
      )
      .returning({ id: schema.mobileSessions.id });
    return rows.length > 0;
  },

  async cleanupExpired(now) {
    await db.delete(schema.mobileAuthRequests).where(lte(schema.mobileAuthRequests.expiresAt, now));
    await db.delete(schema.mobileAuthCodes).where(lte(schema.mobileAuthCodes.expiresAt, now));
    await db.delete(schema.mobileSessions).where(lte(schema.mobileSessions.expiresAt, now));
  },
};
