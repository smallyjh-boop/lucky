import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendReadingPage,
  deleteReading,
  getReading,
  isValidReadingId,
  listReadings,
  listReadingsPage,
  parseReadingListQuery,
  ReadingServiceError,
  saveReading,
  SAVED_READING_LIST_DEFAULT_LIMIT,
  SAVED_READING_LIST_MAX_LIMIT,
  SAVED_READING_LIST_MAX_OFFSET,
  validateSavedReadingInput,
  type ReadingStore,
  type SavedReading,
  type SavedReadingInput,
} from '../src/readings.ts';

function createMemoryStore(): ReadingStore {
  const rows: Array<SavedReading & { userId: string }> = [];
  let seq = 0;
  return {
    async list(userId, options) {
      const sorted = rows
        .filter((r) => r.userId === userId)
        .slice()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(options.offset, options.offset + options.limit);
      return sorted.map(({ userId: _userId, ...rest }) => rest);
    },
    async get(userId, id) {
      const row = rows.find((r) => r.userId === userId && r.id === id);
      if (!row) return null;
      const { userId: _userId, ...rest } = row;
      return rest;
    },
    async create(userId, input) {
      seq += 1;
      const now = new Date(2026, 0, seq).toISOString();
      const row = { id: `reading-${seq}`, userId, ...input, createdAt: now, updatedAt: now };
      rows.push(row);
      const { userId: _userId, ...rest } = row;
      return rest;
    },
    async delete(userId, id) {
      const index = rows.findIndex((r) => r.userId === userId && r.id === id);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
  };
}

const validInput: SavedReadingInput = {
  kind: 'bazi',
  title: '  八字排盘 1990-06-15  ',
  locale: 'zh-hans',
  payload: { input: { date: '1990-06-15' }, result: { pillars: { year: { stem: '庚' } } } },
};

test('存盘数据校验：合法输入会去掉标题首尾空格', () => {
  const result = validateSavedReadingInput(validInput);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.title, '八字排盘 1990-06-15');
    assert.equal(result.value.kind, 'bazi');
  }
});

test('存盘数据校验：拒绝非法类型、标题、语言、payload 和超大 payload', () => {
  assert.deepEqual(validateSavedReadingInput(null), { ok: false, error: 'invalid_body' });
  assert.deepEqual(validateSavedReadingInput([]), { ok: false, error: 'invalid_body' });
  assert.deepEqual(validateSavedReadingInput({ ...validInput, kind: 'unknown' }), { ok: false, error: 'invalid_kind' });
  assert.deepEqual(validateSavedReadingInput({ ...validInput, title: '   ' }), { ok: false, error: 'invalid_title' });
  assert.deepEqual(validateSavedReadingInput({ ...validInput, title: 'x'.repeat(121) }), { ok: false, error: 'invalid_title' });
  assert.deepEqual(validateSavedReadingInput({ ...validInput, locale: 'fr' }), { ok: false, error: 'invalid_locale' });
  assert.deepEqual(validateSavedReadingInput({ ...validInput, payload: null }), { ok: false, error: 'invalid_payload' });
  assert.deepEqual(validateSavedReadingInput({ ...validInput, payload: [] }), { ok: false, error: 'invalid_payload' });
  assert.deepEqual(validateSavedReadingInput({ ...validInput, payload: {} }), { ok: false, error: 'invalid_payload' });
  assert.deepEqual(validateSavedReadingInput({ ...validInput, payload: { body: 'x'.repeat(70 * 1024) } }), {
    ok: false,
    error: 'invalid_payload',
  });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.deepEqual(validateSavedReadingInput({ ...validInput, payload: circular }), { ok: false, error: 'invalid_payload' });
});

test('排盘记录 ID 只接受安全的短字符串', () => {
  assert.equal(isValidReadingId('6f1c1d5e-3c1b-4d1a-9f0e-1234567890ab'), true);
  assert.equal(isValidReadingId('../etc/passwd'), false);
  assert.equal(isValidReadingId(''), false);
  assert.equal(isValidReadingId('a'.repeat(65)), false);
});

test('存盘服务：保存、列表、读取、删除按用户隔离，不能越权访问别人的记录', async () => {
  const store = createMemoryStore();
  const saved = await saveReading(store, 'user-a', validInput);
  assert.equal(saved.title, '八字排盘 1990-06-15');
  assert.equal(saved.kind, 'bazi');
  assert.match(saved.id, /^reading-/);

  const aList = await listReadings(store, 'user-a');
  assert.equal(aList.length, 1);
  assert.equal((await listReadings(store, 'user-b')).length, 0);

  const loaded = await getReading(store, 'user-a', saved.id);
  assert.equal(loaded.id, saved.id);

  // 另一个用户读取/删除同一条记录都返回 404，不泄露存在性
  await assert.rejects(() => getReading(store, 'user-b', saved.id), (err: unknown) => {
    assert.ok(err instanceof ReadingServiceError);
    assert.equal(err.code, 'not_found');
    assert.equal(err.status, 404);
    return true;
  });
  await assert.rejects(() => deleteReading(store, 'user-b', saved.id), (err: unknown) => {
    assert.ok(err instanceof ReadingServiceError);
    assert.equal(err.code, 'not_found');
    return true;
  });

  // 记录仍属于原用户
  assert.equal((await listReadings(store, 'user-a')).length, 1);

  await deleteReading(store, 'user-a', saved.id);
  assert.equal((await listReadings(store, 'user-a')).length, 0);
  await assert.rejects(() => getReading(store, 'user-a', saved.id), ReadingServiceError);
  await assert.rejects(() => deleteReading(store, 'user-a', saved.id), ReadingServiceError);
});

test('存盘服务：非法请求体返回 400 且不写入数据库', async () => {
  const store = createMemoryStore();
  await assert.rejects(() => saveReading(store, 'user-a', { ...validInput, kind: 'bad' }), (err: unknown) => {
    assert.ok(err instanceof ReadingServiceError);
    assert.equal(err.status, 400);
    assert.equal(err.code, 'invalid_input');
    assert.equal(err.detail, 'invalid_kind');
    return true;
  });
  assert.equal((await listReadings(store, 'user-a')).length, 0);
});

test('存盘列表分页：limit/offset 解析有默认值与上限，返回 nextOffset 且按时间倒序', async () => {
  assert.deepEqual(parseReadingListQuery(null), { limit: SAVED_READING_LIST_DEFAULT_LIMIT, offset: 0 });
  assert.deepEqual(parseReadingListQuery(new URLSearchParams('limit=10&offset=20')), { limit: 10, offset: 20 });
  // 超过上限被截断，负数/非法值回退或收敛
  assert.deepEqual(parseReadingListQuery(new URLSearchParams('limit=1000&offset=9999999')), {
    limit: SAVED_READING_LIST_MAX_LIMIT,
    offset: SAVED_READING_LIST_MAX_OFFSET,
  });
  assert.deepEqual(parseReadingListQuery(new URLSearchParams('limit=abc&offset=-5')), {
    limit: SAVED_READING_LIST_DEFAULT_LIMIT,
    offset: 0,
  });
  assert.deepEqual(parseReadingListQuery(new URLSearchParams('limit=0'))?.limit, 1);

  const store = createMemoryStore();
  for (let i = 0; i < 5; i += 1) {
    await saveReading(store, 'user-a', { ...validInput, title: `排盘 ${i}` });
  }
  await saveReading(store, 'user-b', { ...validInput, title: '别人的排盘' });

  // 默认返回第一页（按时间倒序）
  const first = await listReadingsPage(store, 'user-a');
  assert.equal(first.readings.length, 5);
  assert.equal(first.readings[0]?.title, '排盘 4');
  assert.equal(first.nextOffset, null);

  // limit=2 分页
  const page1 = await listReadingsPage(store, 'user-a', new URLSearchParams('limit=2'));
  assert.deepEqual(page1.readings.map((r) => r.title), ['排盘 4', '排盘 3']);
  assert.equal(page1.nextOffset, 2);
  assert.equal(page1.hasMore, true);

  const page2 = await listReadingsPage(store, 'user-a', new URLSearchParams('limit=2&offset=2'));
  assert.deepEqual(page2.readings.map((r) => r.title), ['排盘 2', '排盘 1']);
  assert.equal(page2.nextOffset, 4);

  const page3 = await listReadingsPage(store, 'user-a', new URLSearchParams('limit=2&offset=4'));
  assert.deepEqual(page3.readings.map((r) => r.title), ['排盘 0']);
  assert.equal(page3.nextOffset, null);
  assert.equal(page3.hasMore, false);
  assert.deepEqual(appendReadingPage(page1.readings, [page1.readings[1]!, ...page2.readings]), [
    ...page1.readings, ...page2.readings,
  ]);

  // 用户的记录仍然只返回自己的
  const other = await listReadingsPage(store, 'user-b');
  assert.deepEqual(other.readings.map((r) => r.title), ['别人的排盘']);
});

test('最大 offset 可达且为末页，越界请求不会生成重复的下一页链接', async () => {
  const store = createMemoryStore();
  const reading = await saveReading(store, 'user-a', validInput);
  store.list = async (_, { offset, limit }) => Array.from({ length: limit }, (_, index) => ({
    ...reading, id: `reading-${offset + index}`,
  }));
  const cap = SAVED_READING_LIST_MAX_OFFSET;
  const before = await listReadingsPage(store, 'user-a', new URLSearchParams({ offset: String(cap - 1), limit: '1' }));
  assert.equal(before.nextOffset, cap);
  assert.equal(before.hasMore, true);
  const last = await listReadingsPage(store, 'user-a', new URLSearchParams({ offset: String(before.nextOffset), limit: '1' }));
  assert.equal(last.nextOffset, null);
  assert.equal(last.hasMore, false);
  assert.notEqual(before.readings[0]?.id, last.readings[0]?.id);
  const crossing = await listReadingsPage(store, 'user-a', new URLSearchParams({ offset: String(cap - 1), limit: '100' }));
  assert.equal(crossing.readings.length, 100);
  assert.equal(crossing.nextOffset, null);
});
