/** 排盘记录（存盘）的 Drizzle / PostgreSQL 实现 */
import { and, desc, eq } from 'drizzle-orm';
import { schema } from '@lucky/db';
import type { ReadingStore, SavedReading, SavedReadingKind, SupportedLocale } from '@lucky/api';
import { db } from './db';

type SavedReadingRow = typeof schema.savedReadings.$inferSelect;

function toSavedReading(row: SavedReadingRow): SavedReading {
  return {
    id: row.id,
    kind: row.kind as SavedReadingKind,
    title: row.title,
    payload: row.payload as Record<string, unknown>,
    locale: row.locale as SupportedLocale,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const readingStore: ReadingStore = {
  async list(userId, options) {
    const rows = await db
      .select()
      .from(schema.savedReadings)
      .where(eq(schema.savedReadings.userId, userId))
      .orderBy(desc(schema.savedReadings.createdAt), desc(schema.savedReadings.id))
      .limit(options.limit)
      .offset(options.offset);
    return rows.map(toSavedReading);
  },

  async get(userId, id) {
    const rows = await db
      .select()
      .from(schema.savedReadings)
      .where(and(eq(schema.savedReadings.id, id), eq(schema.savedReadings.userId, userId)))
      .limit(1);
    return rows[0] ? toSavedReading(rows[0]) : null;
  },

  async create(userId, input) {
    const now = new Date();
    const [row] = await db
      .insert(schema.savedReadings)
      .values({
        userId,
        kind: input.kind,
        title: input.title,
        payload: input.payload,
        locale: input.locale,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error('failed to save reading');
    return toSavedReading(row);
  },

  async delete(userId, id) {
    const rows = await db
      .delete(schema.savedReadings)
      .where(and(eq(schema.savedReadings.id, id), eq(schema.savedReadings.userId, userId)))
      .returning({ id: schema.savedReadings.id });
    return rows.length > 0;
  },
};
