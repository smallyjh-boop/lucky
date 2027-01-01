import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getMessages } from '@lucky/content';
import {
  computeMobileAuthCsrfToken,
  MOBILE_AUTH_COOKIE_NAME,
  verifyMobileAuthRequest,
  type MobileAuthRequestRecord,
} from '@lucky/api/mobile-auth';
import { auth, isPlaceholderEmail } from '@/lib/auth';
import { mobileAuthStore } from '@/lib/mobile-auth-db';
import { resolveLocale } from '@/lib/site';

type Props = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ state?: string }>;
};

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const locale = await resolveLocale(params);
  return { title: getMessages(locale).auth.authorizeTitle, robots: { index: false, follow: false } };
}

/**
 * App 登录确认页（仅 GET 展示，不自动完成授权）：
 * 校验 state 与浏览器事务绑定 Cookie 后展示账号、设备和回调地址，
 * 用户点击「授权登录该 App」后才由表单 POST 到 /api/mobile/auth/complete。
 */
export default async function MobileAuthorizePage({ params, searchParams }: Props) {
  const locale = await resolveLocale(params);
  const t = getMessages(locale).auth;
  const { state } = await searchParams;
  const rawState = state ?? '';

  const cookieStore = await cookies();
  const binding = cookieStore.get(MOBILE_AUTH_COOKIE_NAME)?.value ?? '';

  let pending: MobileAuthRequestRecord | null = null;
  if (rawState && binding) {
    try {
      pending = await verifyMobileAuthRequest(mobileAuthStore, { state: rawState, binding });
    } catch {
      pending = null;
    }
  }

  if (!pending || !rawState || !binding) {
    return (
      <article className="tool narrow">
        <h1>{t.authorizeTitle}</h1>
        <p className="error">{t.authorizeInvalid}</p>
      </article>
    );
  }

  const session = await auth.api.getSession({ headers: await headers() }).catch(() => null);
  if (!session) {
    redirect(`/${locale}/login?mobile=${encodeURIComponent(rawState)}`);
  }

  const csrf = computeMobileAuthCsrfToken(binding, rawState);

  return (
    <article className="tool narrow">
      <h1>{t.authorizeTitle}</h1>
      <p className="lead">{t.authorizeLead}</p>
      <section className="profile-card">
        <div>
          <p className="hint">{t.authorizeAccount}</p>
          <p className="profile-name">{session.user.name}</p>
          {!isPlaceholderEmail(session.user.email) && <p className="hint">{session.user.email}</p>}
        </div>
      </section>
      <section className="profile-card">
        <div>
          <p className="hint">{t.authorizeDevice}</p>
          <p>{pending.deviceInfo || '—'}</p>
          <p className="hint">{t.authorizeTarget}</p>
          <p>{pending.redirectUri}</p>
        </div>
      </section>
      <form method="POST" action="/api/mobile/auth/complete" className="form">
        <input type="hidden" name="state" value={rawState} />
        <input type="hidden" name="csrf" value={csrf} />
        <button className="button" type="submit">
          {t.authorizeConfirm}
        </button>
      </form>
      <p className="hint">
        <a href={`/${locale}`}>{t.authorizeCancel}</a>
      </p>
    </article>
  );
}
