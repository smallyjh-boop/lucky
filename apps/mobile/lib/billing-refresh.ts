/** 订阅页刷新触发判断（纯函数，便于单测）：App 回到前台 / 页面重新聚焦时刷新状态 */
export type AppStateLike = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';

/** AppState 从非 active 变为 active（用户从系统浏览器/后台返回 App）时返回 true */
export function shouldRefreshOnAppStateChange(previous: string | null | undefined, next: string): boolean {
  return next === 'active' && previous !== 'active';
}

/** 订阅页首次获得焦点时由初始化流程加载；之后每次重新聚焦都刷新 */
export function shouldRefreshOnFocus(alreadyFocusedOnce: boolean): boolean {
  return alreadyFocusedOnce;
}
