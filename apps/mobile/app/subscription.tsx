import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  type AppStateStatus,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import type { BillingStatusResponse } from '@lucky/api/billing';
import type { MobileUser } from '@lucky/api';
import { deviceLocale, t } from '../lib/i18n';
import { clearSession, getSession, signInWithWeb } from '../lib/auth';
import { shouldRefreshOnAppStateChange, shouldRefreshOnFocus } from '../lib/billing-refresh';
import {
  BillingRequestError,
  createBillingCheckout,
  createBillingPortal,
  getBillingStatus,
  type BillingInterval,
} from '../lib/billing';

type BusyAction = BillingInterval | 'portal' | 'login' | null;

function formatDate(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  return date.toISOString().slice(0, 10);
}

export default function SubscriptionScreen() {
  const router = useRouter();
  const { auth, subscription: s } = t;
  const [user, setUser] = useState<MobileUser | null | undefined>(undefined);
  const [status, setStatus] = useState<BillingStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const userRef = useRef<MobileUser | null | undefined>(undefined);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const focusedOnceRef = useRef(false);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSessionExpired = useCallback(async () => {
    await clearSession();
    if (!mountedRef.current) return;
    userRef.current = null;
    setUser(null);
    setStatus(null);
    setMessage(null);
    setError(auth.sessionExpired);
  }, [auth.sessionExpired]);

  const loadStatus = useCallback(async () => {
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    setLoading(true);
    setError(null);
    try {
      const next = await getBillingStatus();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setStatus(next);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      // 读取失败时清空旧状态，展示错误与重试而不是误显示为免费版
      setStatus(null);
      if (err instanceof BillingRequestError && err.status === 401) {
        await handleSessionExpired();
      } else {
        setError(s.loadFailed);
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, [handleSessionExpired, s.loadFailed]);

  useEffect(() => {
    let active = true;
    (async () => {
      const sessionUser = await getSession();
      if (!active) return;
      userRef.current = sessionUser;
      setUser(sessionUser);
      if (sessionUser) await loadStatus();
    })();
    return () => {
      active = false;
    };
  }, [loadStatus]);

  // 从系统浏览器 / 后台回到 App 时刷新订阅状态（Android 下 openBrowserAsync 可能提前返回）
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const previous = appStateRef.current;
      appStateRef.current = nextState;
      if (shouldRefreshOnAppStateChange(previous, nextState) && userRef.current) {
        void loadStatus();
      }
    });
    return () => subscription.remove();
  }, [loadStatus]);

  // 页面重新获得焦点时刷新（例如从其他页面返回订阅页）
  useFocusEffect(
    useCallback(() => {
      const alreadyFocused = focusedOnceRef.current;
      focusedOnceRef.current = true;
      if (shouldRefreshOnFocus(alreadyFocused) && userRef.current) {
        void loadStatus();
      }
      return undefined;
    }, [loadStatus]),
  );

  async function login() {
    setBusy('login');
    setMessage(null);
    setError(null);
    try {
      const result = await signInWithWeb(deviceLocale);
      if (result.cancelled) {
        setMessage(auth.loginCancelled);
        return;
      }
      userRef.current = result.user;
      setUser(result.user);
      await loadStatus();
    } catch {
      setError(auth.loginFailed);
    } finally {
      setBusy(null);
    }
  }

  async function openCheckout(interval: BillingInterval) {
    setBusy(interval);
    setMessage(null);
    setError(null);
    try {
      const { url } = await createBillingCheckout(interval, deviceLocale);
      await WebBrowser.openBrowserAsync(url);
      setMessage(s.mobileHint);
      await loadStatus();
    } catch (err) {
      if (err instanceof BillingRequestError && err.status === 401) {
        await handleSessionExpired();
      } else if (err instanceof BillingRequestError && err.code === 'billing_not_configured') {
        setError(s.notConfigured);
      } else if (err instanceof BillingRequestError && err.code === 'already_subscribed') {
        setError(s.alreadySubscribed);
      } else {
        setError(s.checkoutFailed);
      }
    } finally {
      setBusy(null);
    }
  }

  async function openPortal() {
    setBusy('portal');
    setMessage(null);
    setError(null);
    try {
      const { url } = await createBillingPortal(deviceLocale);
      await WebBrowser.openBrowserAsync(url);
      setMessage(s.mobileHint);
      await loadStatus();
    } catch (err) {
      if (err instanceof BillingRequestError && err.status === 401) {
        await handleSessionExpired();
      } else if (err instanceof BillingRequestError && err.code === 'billing_not_configured') {
        setError(s.notConfigured);
      } else {
        setError(s.portalFailed);
      }
    } finally {
      setBusy(null);
    }
  }

  function statusLabel(value: string | undefined): string {
    switch (value) {
      case 'active':
        return s.statusActive;
      case 'trialing':
        return s.statusTrialing;
      case 'past_due':
        return s.statusPastDue;
      case 'canceled':
        return s.statusCanceled;
      case 'incomplete':
        return s.statusIncomplete;
      case 'incomplete_expired':
        return s.statusIncompleteExpired;
      case 'unpaid':
        return s.statusUnpaid;
      case 'paused':
        return s.statusPaused;
      case 'expired':
        return s.statusExpired;
      default:
        return s.statusNone;
    }
  }

  const working = busy !== null || loading;
  const loggingIn = busy === 'login';
  const period = formatDate(status?.currentPeriodEnd ?? null);
  const intervals: BillingInterval[] = ['month', 'year'];

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Pressable onPress={() => router.back()} accessibilityRole="button">
        <Text style={styles.link}>{s.back}</Text>
      </Pressable>
      <Text style={styles.title}>{s.title}</Text>
      <Text style={styles.hint}>{s.description}</Text>
      {message && <Text style={styles.hint}>{message}</Text>}
      {error && <Text style={styles.error}>{error}</Text>}

      {user === undefined && (
        <View style={styles.rowCenter}>
          <ActivityIndicator color="#7a1f2b" />
          <Text style={styles.hint}>{auth.loadingAccount}</Text>
        </View>
      )}

      {user === null && (
        <View style={styles.card}>
          <Text style={styles.hint}>{s.loginRequired}</Text>
          <Pressable style={[styles.button, working && styles.disabled]} onPress={login} disabled={working}>
            <Text style={styles.buttonText}>{loggingIn ? auth.loadingAccount : s.login}</Text>
          </Pressable>
        </View>
      )}

      {user && (
        <>
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{s.currentPlan}</Text>
            {loading && !status ? (
              <View style={styles.rowCenter}>
                <ActivityIndicator color="#7a1f2b" />
                <Text style={styles.hint}>{s.loading}</Text>
              </View>
            ) : status ? (
              <>
                <Text style={styles.planName}>{status.plan === 'pro' ? s.planPro : s.planFree}</Text>
                <Text style={styles.hint}>
                  {s.statusLabel}: {statusLabel(status.status)}
                </Text>
                {period.length > 0 && (
                  <Text style={styles.hint}>
                    {(status.cancelAtPeriodEnd || status.plan !== 'pro' ? s.endsOn : s.renewsOn).replace('{date}', period)}
                  </Text>
                )}
                {status.plan === 'pro' && status.cancelAtPeriodEnd && (
                  <Text style={styles.hint}>{s.cancelAtPeriodEnd}</Text>
                )}
                {!status.configured && <Text style={styles.hint}>{s.notConfigured}</Text>}
              </>
            ) : (
              <Pressable style={styles.linkButton} onPress={() => void loadStatus()} disabled={working}>
                <Text style={styles.link}>{loading ? s.loading : s.retry}</Text>
              </Pressable>
            )}
          </View>

          {status && status.configured && (
            <>
              {intervals.map((interval) => {
                const available = status.availableIntervals.includes(interval);
                return (
                  <View key={interval} style={styles.card}>
                    <Text style={styles.itemTitle}>{interval === 'month' ? s.monthly : s.yearly}</Text>
                    <Text style={styles.hint}>{interval === 'month' ? s.monthlyDesc : s.yearlyDesc}</Text>
                    {available ? (
                      <Pressable
                        style={[styles.button, working && styles.disabled]}
                        accessibilityRole="button"
                        onPress={() => void openCheckout(interval)}
                        disabled={working}
                      >
                        <Text style={styles.buttonText}>
                          {busy === interval
                            ? s.loading
                            : interval === 'month'
                              ? s.upgradeMonthly
                              : s.upgradeYearly}
                        </Text>
                      </Pressable>
                    ) : (
                      <Text style={styles.hint}>{s.intervalUnavailable}</Text>
                    )}
                  </View>
                );
              })}

              {status.status !== 'none' && (
                <Pressable
                  style={[styles.buttonSecondary, working && styles.disabled]}
                  accessibilityRole="button"
                  onPress={() => void openPortal()}
                  disabled={working}
                >
                  <Text style={styles.buttonSecondaryText}>{busy === 'portal' ? s.loading : s.manage}</Text>
                </Pressable>
              )}
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 20, gap: 12 },
  title: { fontSize: 26, fontWeight: '700' },
  sectionTitle: { fontSize: 18, fontWeight: '700' },
  card: { borderWidth: 1, borderColor: '#e6dccf', borderRadius: 12, padding: 16, gap: 8 },
  planName: { fontSize: 20, fontWeight: '700' },
  itemTitle: { fontSize: 16, fontWeight: '600' },
  hint: { color: '#6f625a' },
  error: { color: '#c62828' },
  rowCenter: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  link: { color: '#7a1f2b', fontWeight: '600' },
  linkButton: { marginTop: 4 },
  button: { backgroundColor: '#7a1f2b', borderRadius: 24, padding: 12, alignItems: 'center' },
  buttonText: { color: '#fff', fontWeight: '600' },
  buttonSecondary: { borderWidth: 1, borderColor: '#7a1f2b', borderRadius: 24, padding: 10, alignItems: 'center' },
  buttonSecondaryText: { color: '#7a1f2b', fontWeight: '600' },
  disabled: { opacity: 0.6 },
});
