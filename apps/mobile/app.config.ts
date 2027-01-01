/**
 * App 配置，按 APP_VARIANT 区分两个版本（可以同时装在一台手机上）：
 * - lan：内网测试版，连 NAS（http://NAS的IP:3000），图标名带“测试”
 * - production：正式版，连正式网站（https）
 *
 * 服务器地址由 EXPO_PUBLIC_API_URL 决定：本地开发写在 apps/mobile/.env，
 * EAS 构建写在项目的 EAS 环境变量里（lan profile 使用 preview 环境，production profile 使用 production 环境）。
 * 包名可用 APP_BUNDLE_ID 覆盖基础值，内网版会自动追加 .lan 以区分安装。
 */
import type { ConfigContext, ExpoConfig } from 'expo/config';

const variant = process.env.APP_VARIANT === 'production' ? 'production' : 'lan';
const isLan = variant === 'lan';

const baseBundleId = (process.env.APP_BUNDLE_ID?.trim() || 'com.lucky.app').replace(/\.lan$/, '');
const bundleId = isLan ? `${baseBundleId}.lan` : baseBundleId;
const apiUrl = process.env.EXPO_PUBLIC_API_URL?.trim();

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: isLan ? 'Lucky 测试' : 'Lucky',
  slug: 'lucky',
  scheme: isLan ? 'lucky-lan' : 'lucky',
  version: '0.1.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  ios: { bundleIdentifier: bundleId, supportsTablet: false },
  android: { package: bundleId },
  plugins: ['expo-router', ...(isLan ? ['./plugins/with-lan-http.js'] : [])],
  experiments: { typedRoutes: true },
  extra: apiUrl ? { variant, apiUrl } : { variant },
});
