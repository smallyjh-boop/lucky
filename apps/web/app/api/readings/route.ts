/** 存盘接口：列表与保存（需要登录：网站 Cookie 或 App Bearer token） */
import { listReadings, ReadingServiceError, saveReading } from '@lucky/api';
import { errorResponse, getRequestSession, NO_STORE_HEADERS, readJsonBody, unauthorizedResponse } from '@/lib/api-auth';
import { readingStore } from '@/lib/readings-db';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = await getRequestSession(request);
  if (!session) return unauthorizedResponse();
  const readings = await listReadings(readingStore, session.user.id);
  return Response.json({ readings }, { headers: NO_STORE_HEADERS });
}

export async function POST(request: Request) {
  const session = await getRequestSession(request);
  if (!session) return unauthorizedResponse();
  const parsed = await readJsonBody(request);
  if (!parsed.ok) return errorResponse(400, 'invalid_body');
  try {
    const reading = await saveReading(readingStore, session.user.id, parsed.body);
    return Response.json({ reading }, { status: 201, headers: NO_STORE_HEADERS });
  } catch (error) {
    if (error instanceof ReadingServiceError) {
      return errorResponse(error.status, error.detail ?? error.code);
    }
    throw error;
  }
}
