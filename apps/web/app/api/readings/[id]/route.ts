/** 单条存盘接口：读取与删除（校验登录与归属权，别人的记录一律 404） */
import { deleteReading, getReading, ReadingServiceError } from '@lucky/api';
import {
  errorResponse,
  forbiddenOriginResponse,
  getRequestSession,
  isRequestSameOrigin,
  NO_STORE_HEADERS,
  serverErrorResponse,
  unauthorizedResponse,
} from '@/lib/api-auth';
import { readingStore } from '@/lib/readings-db';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  try {
    const session = await getRequestSession(request);
    if (!session) return unauthorizedResponse();
    const { id } = await params;
    try {
      const reading = await getReading(readingStore, session.user.id, id);
      return Response.json({ reading }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      if (error instanceof ReadingServiceError) {
        return errorResponse(error.status, error.code);
      }
      return serverErrorResponse();
    }
  } catch {
    return serverErrorResponse();
  }
}

export async function DELETE(request: Request, { params }: Context) {
  try {
    const session = await getRequestSession(request);
    if (!session) return unauthorizedResponse();
    if (session.kind === 'web' && !isRequestSameOrigin(request)) return forbiddenOriginResponse();
    const { id } = await params;
    try {
      await deleteReading(readingStore, session.user.id, id);
      return Response.json({ ok: true }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      if (error instanceof ReadingServiceError) {
        return errorResponse(error.status, error.code);
      }
      return serverErrorResponse();
    }
  } catch {
    return serverErrorResponse();
  }
}
