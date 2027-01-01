/**
 * 存盘（排盘记录）共享类型与校验逻辑。
 * 纯函数、无 Node 依赖，网站、App 和服务端都可以引用。
 */

export const SAVED_READING_KINDS = ['bazi', 'thai-birthday', 'tarot', 'siamsi', 'phone', 'compatibility'] as const;
export type SavedReadingKind = (typeof SAVED_READING_KINDS)[number];

/** 与 @lucky/content 的 Locale 保持一致（共享包不依赖内容包，避免循环引用） */
export const SUPPORTED_LOCALES = ['th', 'zh-hans', 'zh-hant', 'en'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export const SAVED_READING_TITLE_MAX = 120;
/** JSON 序列化后的最大字符数，防止超大请求体写入数据库 */
export const SAVED_READING_PAYLOAD_MAX_CHARS = 64 * 1024;

export type ReadingPayload = Record<string, unknown>;

export interface SavedReading {
  id: string;
  kind: SavedReadingKind;
  title: string;
  payload: ReadingPayload;
  locale: SupportedLocale;
  createdAt: string;
  updatedAt: string;
}

export interface SavedReadingInput {
  kind: SavedReadingKind;
  title: string;
  payload: ReadingPayload;
  locale: SupportedLocale;
}

export interface SavedReadingListResponse {
  readings: SavedReading[];
}

export interface SavedReadingResponse {
  reading: SavedReading;
}

export interface DeleteReadingResponse {
  ok: true;
}

export interface ApiErrorResponse {
  error: string;
}

export interface MobileUser {
  id: string;
  name: string;
  email: string;
  image: string | null;
  locale: string;
}

export interface MobileAuthStartRequest {
  redirectUri: string;
  codeChallenge: string;
  locale: SupportedLocale;
}

export interface MobileAuthStartResponse {
  state: string;
  loginUrl: string;
}

export interface MobileAuthExchangeRequest {
  code: string;
  state: string;
  verifier: string;
}

export interface MobileAuthExchangeResponse {
  token: string;
  expiresAt: string;
  user: MobileUser;
}

export interface MobileSessionResponse {
  user: MobileUser;
}

/** 存盘数据访问接口：网站用 Drizzle + PostgreSQL 实现，测试用内存实现 */
export interface ReadingStore {
  list(userId: string): Promise<SavedReading[]>;
  get(userId: string, id: string): Promise<SavedReading | null>;
  create(userId: string, input: SavedReadingInput): Promise<SavedReading>;
  delete(userId: string, id: string): Promise<boolean>;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: ValidationErrorCode };

export type ValidationErrorCode =
  | 'invalid_body'
  | 'invalid_kind'
  | 'invalid_title'
  | 'invalid_payload'
  | 'invalid_locale';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isSavedReadingKind(value: unknown): value is SavedReadingKind {
  return typeof value === 'string' && (SAVED_READING_KINDS as readonly string[]).includes(value);
}

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

export function validateSavedReadingInput(raw: unknown): ValidationResult<SavedReadingInput> {
  if (!isPlainObject(raw)) return { ok: false, error: 'invalid_body' };

  if (!isSavedReadingKind(raw.kind)) return { ok: false, error: 'invalid_kind' };

  if (typeof raw.title !== 'string') return { ok: false, error: 'invalid_title' };
  const title = raw.title.trim();
  if (title.length === 0 || title.length > SAVED_READING_TITLE_MAX) return { ok: false, error: 'invalid_title' };

  if (!isSupportedLocale(raw.locale)) return { ok: false, error: 'invalid_locale' };

  if (!isPlainObject(raw.payload) || Object.keys(raw.payload).length === 0) return { ok: false, error: 'invalid_payload' };
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(raw.payload);
  } catch {
    return { ok: false, error: 'invalid_payload' };
  }
  if (!serialized || serialized.length > SAVED_READING_PAYLOAD_MAX_CHARS) return { ok: false, error: 'invalid_payload' };

  return {
    ok: true,
    value: { kind: raw.kind, title, payload: raw.payload, locale: raw.locale },
  };
}

const READING_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidReadingId(value: unknown): value is string {
  return typeof value === 'string' && READING_ID_PATTERN.test(value);
}

export class ReadingServiceError extends Error {
  readonly code: 'invalid_input' | 'not_found';
  readonly status: 400 | 404;
  readonly detail?: ValidationErrorCode;

  constructor(code: 'invalid_input' | 'not_found', status: 400 | 404, detail?: ValidationErrorCode) {
    super(code);
    this.name = 'ReadingServiceError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export async function listReadings(store: ReadingStore, userId: string): Promise<SavedReading[]> {
  return store.list(userId);
}

export async function getReading(store: ReadingStore, userId: string, id: string): Promise<SavedReading> {
  if (!isValidReadingId(id)) throw new ReadingServiceError('not_found', 404);
  const reading = await store.get(userId, id);
  // 别人的记录和不存在一样返回 404，避免泄露记录是否存在
  if (!reading) throw new ReadingServiceError('not_found', 404);
  return reading;
}

export async function saveReading(store: ReadingStore, userId: string, rawInput: unknown): Promise<SavedReading> {
  const parsed = validateSavedReadingInput(rawInput);
  if (!parsed.ok) throw new ReadingServiceError('invalid_input', 400, parsed.error);
  return store.create(userId, parsed.value);
}

export async function deleteReading(store: ReadingStore, userId: string, id: string): Promise<void> {
  if (!isValidReadingId(id)) throw new ReadingServiceError('not_found', 404);
  const deleted = await store.delete(userId, id);
  if (!deleted) throw new ReadingServiceError('not_found', 404);
}
