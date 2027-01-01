/** App 匿名发起登录的进程内限流（按客户端 IP + 固定时间窗） */
import { FixedWindowRateLimiter } from '@lucky/api/http-security';

export const mobileAuthStartRateLimiter = new FixedWindowRateLimiter(10, 60 * 1000);
