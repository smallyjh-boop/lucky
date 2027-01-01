import assert from 'node:assert/strict';
import { test } from 'node:test';
import { subscriptionViewState } from '../lib/billing-ui.ts';

test('订阅页视图状态：区分未登录 / 读取失败 / 正常，失败不误显示为免费版', () => {
  assert.equal(subscriptionViewState(false, false), 'logged-out');
  assert.equal(subscriptionViewState(false, true), 'logged-out');
  assert.equal(subscriptionViewState(true, true), 'error');
  assert.equal(subscriptionViewState(true, false), 'ready');
});
