/** 存盘接口：列表（分页）与保存（需要登录：网站 Cookie 或 App 独立移动会话 Bearer token） */
import { listReadingsPage, ReadingServiceError, saveReading } from '@lucky/api';
import { JSON_BODY_LIMIT } from '@lucky/api/http-security';
import {
  errorResponse,
  forbiddenOriginResponse,
  getRequestSession,
  isRequestSameOrigin,
  NO_STORE_HEADERS,
  payloadTooLargeResponse,
  readJsonBody,
  serverErrorResponse,
  unauthorizedResponse,
} from '@/lib/api-auth';
import { readingStore } from '@/lib/readings-db';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const session = await getRequestSession(request);
    if (!session) return unauthorizedResponse();
    const url = new URL(request.url);
    const page = await listReadingsPage(readingStore, session.user.id, url.searchParams);
    return Response.json(
      { readings: page.readings, nextOffset: page.nextOffset, hasMore: page.hasMore },
      { headers: NO_STORE_HEADERS },
    );
  } catch {
    return serverErrorResponse();
  }
}

export async function POST(request: Request) {
  try {
    const session = await getRequestSession(request);
    if (!session) return unauthorizedResponse();
    // Cookie 会话的写请求必须是同源；App 的 Bearer 请求不受浏览器 CSRF 影响
    if (session.kind === 'web' && !isRequestSameOrigin(request)) return forbiddenOriginResponse();

    const parsed = await readJsonBody(request, JSON_BODY_LIMIT);
    if (!parsed.ok) {
      return parsed.status === 413 ? payloadTooLargeResponse() : errorResponse(400, 'invalid_body');
    }
    try {
      const reading = await saveReading(readingStore, session.user.id, parsed.body);
      return Response.json({ reading }, { status: 201, headers: NO_STORE_HEADERS });
    } catch (error) {
      if (error instanceof ReadingServiceError) {
        return errorResponse(error.status, error.detail ?? error.code);
      }
      return serverErrorResponse();
    }
  } catch {
    return serverErrorResponse();
  }
}
