/** App 端存盘接口：使用安全存储里的会话 token 调用 Web 端 /api/readings */
import type { SavedReading, SavedReadingInput, SavedReadingListResponse, SavedReadingResponse } from '@lucky/api';
import { API_URL } from './i18n';
import { clearSession, getSessionToken } from './auth';

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getSessionToken();
  if (!token) throw new ApiRequestError(401, 'unauthorized');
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

async function parseError(res: Response): Promise<ApiRequestError> {
  let code = 'request_failed';
  try {
    const data = (await res.json()) as { error?: string };
    if (data.error) code = data.error;
  } catch {
    // ignore
  }
  return new ApiRequestError(res.status, code);
}

export async function listSavedReadings(offset = 0): Promise<SavedReadingListResponse> {
  const res = await authedFetch(`/api/readings?offset=${offset}`);
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as SavedReadingListResponse;
}

export async function saveSavedReading(input: SavedReadingInput): Promise<SavedReading> {
  const res = await authedFetch('/api/readings', { method: 'POST', body: JSON.stringify(input) });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as SavedReadingResponse;
  return data.reading;
}

export async function getSavedReading(id: string): Promise<SavedReading> {
  const res = await authedFetch(`/api/readings/${encodeURIComponent(id)}`);
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as SavedReadingResponse;
  return data.reading;
}

export async function deleteSavedReading(id: string): Promise<void> {
  const res = await authedFetch(`/api/readings/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw await parseError(res);
}
