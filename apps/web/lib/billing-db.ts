/** 共享订阅与支付：Drizzle / PostgreSQL 实现（用户 Customer 映射、订阅记录、Webhook 幂等） */
import { and, eq, sql } from 'drizzle-orm';
import { schema } from '@lucky/db';
import {
  choosePrimarySubscription,
  type BillingInterval,
  type BillingStore,
  type BillingWebhookStore,
  type SubscriptionEventMarker,
  type SubscriptionRecord,
  type SubscriptionStatus,
  type SubscriptionUpsert,
} from '@lucky/api/billing';
import { db } from './db';

type SubscriptionRow = typeof schema.subscriptions.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Transaction;

function toRecord(row: SubscriptionRow): SubscriptionRecord {
  const interval: BillingInterval | null = row.interval === 'month' || row.interval === 'year' ? row.interval : null;
  return {
    id: row.id,
    userId: row.userId,
    stripeCustomerId: row.stripeCustomerId,
    stripeSubscriptionId: row.stripeSubscriptionId,
    priceId: row.priceId,
    plan: row.plan === 'free' ? 'free' : 'pro',
    interval,
    status: row.status,
    currentPeriodEnd: row.currentPeriodEnd,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    lastEventCreated: row.lastEventCreated ?? null,
    lastEventId: row.lastEventId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function watermarkNewerSql(marker: SubscriptionEventMarker) {
  return sql`${schema.subscriptions.lastEventCreated} IS NULL
    OR ${schema.subscriptions.lastEventCreated} < ${marker.eventCreated}
    OR (${schema.subscriptions.lastEventCreated} = ${marker.eventCreated}
      AND (${schema.subscriptions.lastEventId} IS NULL OR ${schema.subscriptions.lastEventId} < ${marker.eventId}))`;
}

function createWebhookStore(executor: Executor): BillingWebhookStore {
  return {
    async lockSubscription(stripeSubscriptionId) {
      // 事务级 advisory lock：行尚不存在时也能串行化同一订阅的并发事件
      await executor.execute(sql`select pg_advisory_xact_lock(hashtextextended(${stripeSubscriptionId}, 0))`);
    },

    async findSubscriptionByStripeId(stripeSubscriptionId) {
      const rows = await executor
        .select()
        .from(schema.subscriptions)
        .where(eq(schema.subscriptions.stripeSubscriptionId, stripeSubscriptionId))
        .limit(1)
        .for('update');
      return rows[0] ? toRecord(rows[0]) : null;
    },

    async findCustomerOwner(stripeCustomerId) {
      const rows = await executor
        .select({ userId: schema.billingCustomers.userId })
        .from(schema.billingCustomers)
        .where(eq(schema.billingCustomers.stripeCustomerId, stripeCustomerId))
        .limit(1);
      return rows[0]?.userId ?? null;
    },

    async upsertSubscription(input: SubscriptionUpsert, marker: SubscriptionEventMarker) {
      const now = new Date();
      const values = {
        userId: input.userId,
        stripeCustomerId: input.stripeCustomerId,
        stripeSubscriptionId: input.stripeSubscriptionId,
        priceId: input.priceId,
        plan: input.plan,
        interval: input.interval,
        status: input.status,
        currentPeriodEnd: input.currentPeriodEnd,
        cancelAtPeriodEnd: input.cancelAtPeriodEnd,
        lastEventCreated: marker.eventCreated,
        lastEventId: marker.eventId,
        updatedAt: now,
      };
      await executor
        .insert(schema.subscriptions)
        .values(values)
        .onConflictDoUpdate({
          target: schema.subscriptions.stripeSubscriptionId,
          set: {
            userId: values.userId,
            stripeCustomerId: values.stripeCustomerId,
            priceId: values.priceId,
            plan: values.plan,
            interval: values.interval,
            status: values.status,
            currentPeriodEnd: values.currentPeriodEnd,
            cancelAtPeriodEnd: values.cancelAtPeriodEnd,
            lastEventCreated: values.lastEventCreated,
            lastEventId: values.lastEventId,
            updatedAt: now,
          },
          setWhere: watermarkNewerSql(marker),
        });
    },

    async updateSubscriptionStatusByStripeId(stripeSubscriptionId, status: SubscriptionStatus, marker) {
      const rows = await executor
        .update(schema.subscriptions)
        .set({
          status,
          lastEventCreated: marker.eventCreated,
          lastEventId: marker.eventId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.subscriptions.stripeSubscriptionId, stripeSubscriptionId),
            watermarkNewerSql(marker),
          ),
        )
        .returning({ id: schema.subscriptions.id });
      return rows.length > 0;
    },
  };
}

export const billingStore: BillingStore = {
  async getLatestSubscription(userId) {
    const rows = await db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.userId, userId));
    return choosePrimarySubscription(rows.map(toRecord));
  },

  async getCustomerIdForUser(userId) {
    const rows = await db
      .select({ stripeCustomerId: schema.billingCustomers.stripeCustomerId })
      .from(schema.billingCustomers)
      .where(eq(schema.billingCustomers.userId, userId))
      .limit(1);
    return rows[0]?.stripeCustomerId ?? null;
  },

  async saveCustomerId(userId, stripeCustomerId) {
    const now = new Date();
    await db
      .insert(schema.billingCustomers)
      .values({ userId, stripeCustomerId, updatedAt: now })
      .onConflictDoUpdate({
        target: schema.billingCustomers.userId,
        set: { stripeCustomerId, updatedAt: now },
      });
  },

  async processWebhookEvent(eventId, type, apply) {
    return db.transaction(async (tx) => {
      const inserted = await tx
        .insert(schema.stripeWebhookEvents)
        .values({ eventId, type })
        .onConflictDoNothing()
        .returning({ eventId: schema.stripeWebhookEvents.eventId });
      if (inserted.length === 0) return 'duplicate';
      await apply(createWebhookStore(tx));
      return 'processed';
    });
  },
};
