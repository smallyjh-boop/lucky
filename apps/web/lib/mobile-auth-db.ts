/** App 端登录授权请求/授权码的 Drizzle / PostgreSQL 实现 */
import { and, eq, gt, isNull } from 'drizzle-orm';
import { schema } from '@lucky/db';
import type { MobileAuthStore } from '@lucky/api/mobile-auth';
import type { SupportedLocale } from '@lucky/api';
import { db } from './db';

type RequestRow = typeof schema.mobileAuthRequests.$inferSelect;
type CodeRow = typeof schema.mobileAuthCodes.$inferSelect;

function toRequestRecord(row: RequestRow) {
  return {
    id: row.id,
    stateHash: row.stateHash,
    redirectUri: row.redirectUri,
    codeChallenge: row.codeChallenge,
    locale: row.locale as SupportedLocale,
    expiresAt: row.expiresAt,
    consumedAt: row.consumedAt,
  };
}

function toCodeRecord(row: CodeRow) {
  return {
    id: row.id,
    codeHash: row.codeHash,
    stateHash: row.stateHash,
    userId: row.userId,
    sessionToken: row.sessionToken,
    sessionExpiresAt: row.sessionExpiresAt,
    redirectUri: row.redirectUri,
    codeChallenge: row.codeChallenge,
    locale: row.locale as SupportedLocale,
    expiresAt: row.expiresAt,
    consumedAt: row.consumedAt,
  };
}

export const mobileAuthStore: MobileAuthStore = {
  async createRequest(input) {
    await db.insert(schema.mobileAuthRequests).values({
      stateHash: input.stateHash,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      locale: input.locale,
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
          gt(schema.mobileAuthRequests.expiresAt, now),
        ),
      )
      .limit(1);
    return rows[0] ? toRequestRecord(rows[0]) : null;
  },

  async consumeRequest(stateHash, now) {
    const rows = await db
      .update(schema.mobileAuthRequests)
      .set({ consumedAt: now })
      .where(
        and(
          eq(schema.mobileAuthRequests.stateHash, stateHash),
          isNull(schema.mobileAuthRequests.consumedAt),
          gt(schema.mobileAuthRequests.expiresAt, now),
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
      sessionToken: input.sessionToken,
      sessionExpiresAt: input.sessionExpiresAt,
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
};
