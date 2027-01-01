/** App 端订阅接口：使用安全存储里的移动会话 token（Bearer）调用 Web 端 /api/billing/* */
import type { BillingStatusResponse } from '@lucky/api/billing';
import { API_URL } from './i18n';
import { clearSession, getSessionToken } from './auth';

export type BillingInterval = 'month' | 'year';

export class BillingRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = 'BillingRequestError';
    this.status = status;
    this.code = code;
  }
}

async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getSessionToken();
  if (!token) throw new BillingRequestError(401, 'unauthorized');
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  if (res.status === 401) await clearSession();
  return res;
}

async function parseError(res: Response): Promise<BillingRequestError> {
  let code = 'request_failed';
  try {
    const data = (await res.json()) as { error?: string };
    if (data.error) code = data.error;
  } catch {
    // ignore
  }
  return new BillingRequestError(res.status, code);
}

export async function getBillingStatus(): Promise<BillingStatusResponse> {
  const res = await authedFetch('/api/billing/status');
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as BillingStatusResponse;
}

export async function createBillingCheckout(interval: BillingInterval, locale: string): Promise<{ url: string }> {
  const res = await authedFetch('/api/billing/checkout', {
    method: 'POST',
    body: JSON.stringify({ interval, locale }),
  });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as { url?: unknown };
  if (typeof data.url !== 'string') throw new BillingRequestError(502, 'invalid_response');
  return { url: data.url };
}

export async function createBillingPortal(locale: string): Promise<{ url: string }> {
  const res = await authedFetch('/api/billing/portal', {
    method: 'POST',
    body: JSON.stringify({ locale }),
  });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as { url?: unknown };
  if (typeof data.url !== 'string') throw new BillingRequestError(502, 'invalid_response');
  return { url: data.url };
}
