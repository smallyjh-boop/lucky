'use client';

/** 订阅方案按钮：调用 /api/billing/checkout 或 /api/billing/portal 后跳转到 Stripe */
import { useState } from 'react';
import Link from 'next/link';
import type { SubscriptionMessages } from '@/lib/billing-ui';

type Interval = 'month' | 'year';
type Busy = Interval | 'portal' | null;

export function SubscriptionActions({
  locale,
  t,
  signedIn,
  configured,
  availableIntervals,
  canManage,
  alreadySubscribed,
}: {
  locale: string;
  t: SubscriptionMessages;
  signedIn: boolean;
  configured: boolean;
  availableIntervals: Interval[];
  canManage: boolean;
  alreadySubscribed: boolean;
}) {
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);

  async function start(path: '/api/billing/checkout' | '/api/billing/portal', body: unknown, action: Busy) {
    setBusy(action);
    setError(null);
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.status === 401) {
        window.location.assign(`/${locale}/login`);
        return;
      }
      const data = (await response.json().catch(() => null)) as { url?: unknown; error?: unknown } | null;
      if (!response.ok || !data || typeof data.url !== 'string') {
        if (data?.error === 'billing_not_configured' || data?.error === 'price_not_configured') {
          setError(t.notConfigured);
        } else if (data?.error === 'already_subscribed') {
          setError(t.alreadySubscribed);
        } else {
          setError(action === 'portal' ? t.portalFailed : t.checkoutFailed);
        }
        return;
      }
      window.location.assign(data.url);
    } catch {
      setError(action === 'portal' ? t.portalFailed : t.checkoutFailed);
    } finally {
      setBusy(null);
    }
  }

  const intervals: Interval[] = ['month', 'year'];

  return (
    <section>
      <div className="plan-grid">
        {intervals.map((interval) => {
          const available = configured && availableIntervals.includes(interval);
          return (
            <div className="plan-card" key={interval}>
              <h2>{interval === 'month' ? t.monthly : t.yearly}</h2>
              <p>{interval === 'month' ? t.monthlyDesc : t.yearlyDesc}</p>
              {!available ? (
                <p className="hint">{configured ? t.intervalUnavailable : t.notConfigured}</p>
              ) : !signedIn ? (
                <Link className="button" href={`/${locale}/login`}>
                  {t.login}
                </Link>
              ) : alreadySubscribed ? (
                <p className="hint">{t.alreadySubscribed}</p>
              ) : (
                <button
                  type="button"
                  className="button"
                  disabled={busy !== null}
                  onClick={() =>
                    void start(
                      '/api/billing/checkout',
                      { interval, locale },
                      interval,
                    )
                  }
                >
                  {busy === interval
                    ? t.loading
                    : interval === 'month'
                      ? t.upgradeMonthly
                      : t.upgradeYearly}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {signedIn && configured && canManage && (
        <div className="plan-manage">
          <button
            type="button"
            className="button secondary"
            disabled={busy !== null}
            onClick={() => void start('/api/billing/portal', { locale }, 'portal')}
          >
            {busy === 'portal' ? t.loading : t.manage}
          </button>
        </div>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
