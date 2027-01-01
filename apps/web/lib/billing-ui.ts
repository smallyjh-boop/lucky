import type { Messages } from '@lucky/content';

export type SubscriptionMessages = Messages['subscription'];

export type SubscriptionViewState = 'logged-out' | 'error' | 'ready';

/** 区分未登录 / 读取失败 / 可展示状态，避免读取失败被误显示为免费版 */
export function subscriptionViewState(signedIn: boolean, loadFailed: boolean): SubscriptionViewState {
  if (!signedIn) return 'logged-out';
  if (loadFailed) return 'error';
  return 'ready';
}

/** 把订阅状态映射为四语显示文案；未知状态回退到通用状态文案 */
export function subscriptionStatusLabel(status: string, t: SubscriptionMessages): string {
  switch (status) {
    case 'active':
      return t.statusActive;
    case 'trialing':
      return t.statusTrialing;
    case 'past_due':
      return t.statusPastDue;
    case 'canceled':
      return t.statusCanceled;
    case 'incomplete':
      return t.statusIncomplete;
    case 'incomplete_expired':
      return t.statusIncompleteExpired;
    case 'unpaid':
      return t.statusUnpaid;
    case 'paused':
      return t.statusPaused;
    case 'expired':
      return t.statusExpired;
    case 'none':
      return t.statusNone;
    default:
      return status;
  }
}

export function formatBillingDate(iso: string | null, locale: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const intlLocale =
    locale === 'th' ? 'th-TH' : locale === 'zh-hans' ? 'zh-CN' : locale === 'zh-hant' ? 'zh-TW' : 'en-US';
  try {
    return new Intl.DateTimeFormat(intlLocale, { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}
