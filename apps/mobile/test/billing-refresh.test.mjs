import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shouldRefreshOnAppStateChange, shouldRefreshOnFocus } from '../lib/billing-refresh.ts';

test('移动端订阅刷新：App 从后台/非活跃回到 active 时刷新，停留在 active 不重复请求', () => {
  assert.equal(shouldRefreshOnAppStateChange('background', 'active'), true);
  assert.equal(shouldRefreshOnAppStateChange('inactive', 'active'), true);
  assert.equal(shouldRefreshOnAppStateChange('unknown', 'active'), true);
  assert.equal(shouldRefreshOnAppStateChange(null, 'active'), true);
  assert.equal(shouldRefreshOnAppStateChange('active', 'active'), false);
  assert.equal(shouldRefreshOnAppStateChange('active', 'background'), false);
  assert.equal(shouldRefreshOnAppStateChange('background', 'inactive'), false);
});

test('移动端订阅刷新：首次聚焦由初始化加载，之后重新聚焦才刷新', () => {
  assert.equal(shouldRefreshOnFocus(false), false);
  assert.equal(shouldRefreshOnFocus(true), true);
});
