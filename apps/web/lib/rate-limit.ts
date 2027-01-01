/** App 匿名发起登录的进程内限流（按客户端 IP + 固定时间窗） */
import { FixedWindowRateLimiter } from '@lucky/api/http-security';

export const mobileAuthStartRateLimiter = new FixedWindowRateLimiter(10, 60 * 1000);

/** 已登录用户创建订阅 Checkout / Billing Portal 的进程内限流（按 userId + 不同操作分别计数） */
export const billingCheckoutRateLimiter = new FixedWindowRateLimiter(10, 60 * 1000);
export const billingPortalRateLimiter = new FixedWindowRateLimiter(20, 60 * 1000);
