/** 共享订阅与支付：Drizzle / PostgreSQL 实现（用户 Customer 映射、订阅记录、Webhook 幂等） */
import { desc, eq } from 'drizzle-orm';
import { schema } from '@lucky/db';
import type {
  BillingInterval,
  BillingStore,
  BillingWebhookStore,
  SubscriptionRecord,
  SubscriptionStatus,
  SubscriptionUpsert,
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
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function createWebhookStore(executor: Executor): BillingWebhookStore {
  return {
    async findSubscriptionByStripeId(stripeSubscriptionId) {
      const rows = await executor
        .select()
        .from(schema.subscriptions)
        .where(eq(schema.subscriptions.stripeSubscriptionId, stripeSubscriptionId))
        .limit(1);
      return rows[0] ? toRecord(rows[0]) : null;
    },

    async upsertSubscription(input: SubscriptionUpsert) {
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
            updatedAt: now,
          },
        });
    },

    async updateSubscriptionStatusByStripeId(stripeSubscriptionId, status: SubscriptionStatus) {
      const rows = await executor
        .update(schema.subscriptions)
        .set({ status, updatedAt: new Date() })
        .where(eq(schema.subscriptions.stripeSubscriptionId, stripeSubscriptionId))
        .returning({ id: schema.subscriptions.id });
      return rows.length > 0;
    },

    async saveCustomerId(userId, stripeCustomerId) {
      const now = new Date();
      await executor
        .insert(schema.billingCustomers)
        .values({ userId, stripeCustomerId, updatedAt: now })
        .onConflictDoUpdate({
          target: schema.billingCustomers.userId,
          set: { stripeCustomerId, updatedAt: now },
        });
    },
  };
}

export const billingStore: BillingStore = {
  async getLatestSubscription(userId) {
    const rows = await db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.userId, userId))
      .orderBy(desc(schema.subscriptions.updatedAt), desc(schema.subscriptions.createdAt))
      .limit(1);
    return rows[0] ? toRecord(rows[0]) : null;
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
    await createWebhookStore(db).saveCustomerId(userId, stripeCustomerId);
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
