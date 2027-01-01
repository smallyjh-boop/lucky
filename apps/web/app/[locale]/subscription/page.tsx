import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { getMessages } from '@lucky/content';
import { buildBillingStatus, readBillingConfig, type SubscriptionRecord } from '@lucky/api/billing';
import { SubscriptionActions } from '@/components/SubscriptionActions';
import { SubscriptionLoadError } from '@/components/SubscriptionLoadError';
import { auth } from '@/lib/auth';
import { billingStore } from '@/lib/billing-db';
import { formatBillingDate, subscriptionStatusLabel, subscriptionViewState } from '@/lib/billing-ui';
import { alternatesFor, resolveLocale } from '@/lib/site';

type Props = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ checkout?: string; portal?: string; source?: string }>;
};

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: Pick<Props, 'params'>): Promise<Metadata> {
  const locale = await resolveLocale(params);
  const t = getMessages(locale).subscription;
  return { title: t.title, description: t.description, alternates: alternatesFor(locale, '/subscription') };
}

export default async function SubscriptionPage({ params, searchParams }: Props) {
  const locale = await resolveLocale(params);
  const m = getMessages(locale);
  const t = m.subscription;
  const session = await auth.api.getSession({ headers: await headers() }).catch(() => null);

  let subscription: SubscriptionRecord | null = null;
  let loadFailed = false;
  if (session) {
    try {
      subscription = await billingStore.getLatestSubscription(session.user.id);
    } catch {
      // 读取失败不能当成免费版展示，页面显示错误与重试
      loadFailed = true;
    }
  }
  const viewState = subscriptionViewState(Boolean(session), loadFailed);
  const config = readBillingConfig(process.env);
  const status = buildBillingStatus(config, subscription);
  const { checkout, portal, source } = await searchParams;
  const fromMobile = source === 'mobile';
  const periodDate = formatBillingDate(status.currentPeriodEnd, locale);
  const showEndsOn = status.cancelAtPeriodEnd || status.plan !== 'pro';

  return (
    <article className="tool">
      <h1>{t.title}</h1>
      <p className="lead">{t.description}</p>

      {checkout === 'success' && (
        <p className="hint block">
          {t.success}
          {fromMobile ? ` ${t.mobileHint}` : ''}
        </p>
      )}
      {checkout === 'cancelled' && <p className="hint block">{t.cancelled}</p>}
      {portal === 'return' && (
        <p className="hint block">
          {t.portalReturn}
          {fromMobile ? ` ${t.mobileHint}` : ''}
        </p>
      )}
      {!status.configured && <p className="hint block">{t.notConfigured}</p>}

      <section className="subscription-status">
        <h2>{t.currentPlan}</h2>
        {viewState === 'error' ? (
          <SubscriptionLoadError message={t.loadFailed} retryLabel={t.retry} loadingLabel={t.loading} />
        ) : viewState === 'logged-out' ? (
          <p className="hint">{t.loginRequired}</p>
        ) : (
          <>
            <p className="plan-name">
              <span className={`badge${status.plan === 'pro' ? ' pro' : ''}`}>
                {status.plan === 'pro' ? t.planPro : t.planFree}
              </span>
            </p>
            <p className="hint">
              {t.statusLabel}: {subscriptionStatusLabel(status.status, t)}
            </p>
            {periodDate && (
              <p className="hint">
                {showEndsOn ? t.endsOn.replace('{date}', periodDate) : t.renewsOn.replace('{date}', periodDate)}
              </p>
            )}
            {status.plan === 'pro' && status.cancelAtPeriodEnd && <p className="hint">{t.cancelAtPeriodEnd}</p>}
          </>
        )}
      </section>

      <h2>{t.featuresTitle}</h2>
      <ul className="plan-features">
        <li>{t.featureCharts}</li>
        <li>{t.featureSync}</li>
        <li>{t.featureReminders}</li>
      </ul>
      <p className="hint">{t.freePlanDesc}</p>
      <p className="hint">{t.proPlanDesc}</p>

      {viewState !== 'error' && (
        <SubscriptionActions
          locale={locale}
          t={t}
          signedIn={Boolean(session)}
          configured={status.configured}
          availableIntervals={status.availableIntervals}
          canManage={Boolean(subscription)}
          alreadySubscribed={status.plan === 'pro'}
        />
      )}
    </article>
  );
}
