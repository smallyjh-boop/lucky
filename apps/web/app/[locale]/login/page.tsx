import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getMessages } from '@lucky/content';
import { LoginButtons } from '@/components/LoginButtons';
import { TestLoginForm } from '@/components/TestLoginForm';
import { auth, enabledProviders, testLoginEnabled } from '@/lib/auth';
import { resolveLocale } from '@/lib/site';

type Props = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ error?: string; mobile?: string }>;
};

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const locale = await resolveLocale(params);
  return { title: getMessages(locale).auth.title, robots: { index: false, follow: false } };
}

export default async function LoginPage({ params, searchParams }: Props) {
  const locale = await resolveLocale(params);
  const t = getMessages(locale).auth;
  const session = await auth.api.getSession({ headers: await headers() }).catch(() => null);
  const { error, mobile } = await searchParams;
  // App 端登录：已登录时只跳到确认页（GET 仅展示，不会自动完成授权），由用户点击按钮 POST 确认
  if (session) {
    redirect(mobile ? `/${locale}/login/authorize?state=${encodeURIComponent(mobile)}` : `/${locale}/me`);
  }

  return (
    <article className="tool narrow">
      <h1>{t.title}</h1>
      <p className="lead">{t.subtitle}</p>
      {mobile && <p className="hint">{t.mobileHint}</p>}
      {error && <p className="error">{t.failed}</p>}
      {enabledProviders.length > 0 && (
        <LoginButtons providers={enabledProviders} locale={locale} t={t} mobile={mobile} />
      )}
      {testLoginEnabled && <TestLoginForm locale={locale} t={t} mobile={mobile} />}
      {enabledProviders.length === 0 && !testLoginEnabled && <p className="hint">{t.notConfigured}</p>}
      <p className="hint">{t.terms}</p>
    </article>
  );
}
