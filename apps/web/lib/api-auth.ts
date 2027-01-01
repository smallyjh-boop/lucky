/** 服务端接口公用：从请求中读取会话（支持网站 Cookie 与 App Bearer token） */
import { auth } from './auth';

export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export async function getRequestSession(request: Request) {
  return auth.api.getSession({ headers: request.headers }).catch(() => null);
}

export function unauthorizedResponse() {
  return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE_HEADERS });
}

export function errorResponse(status: number, error: string) {
  return Response.json({ error }, { status, headers: NO_STORE_HEADERS });
}

export async function readJsonBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return { ok: false };
  }
}
