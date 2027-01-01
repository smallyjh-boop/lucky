'use client';

/**
 * 最近一次排盘结果暂存在浏览器本地，供“我的”页面保存当前排盘。
 * 只保存计算输入与结果，不含账号信息。
 */
import { validateSavedReadingInput, type SavedReadingInput } from '@lucky/api/readings';

const STORAGE_KEY = 'lucky.pendingReading.v1';

export function savePendingReading(input: SavedReadingInput): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(input));
  } catch {
    // 无痕模式或存储不可用时忽略，不影响排盘本身
  }
}

export function loadPendingReading(): SavedReadingInput | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const validated = validateSavedReadingInput(parsed);
    return validated.ok ? validated.value : null;
  } catch {
    return null;
  }
}

export function clearPendingReading(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
