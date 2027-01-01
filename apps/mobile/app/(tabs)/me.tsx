import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import type { MobileUser, SavedReading } from '@lucky/api';
import { appendReadingPage } from '@lucky/api/readings';
import { deviceLocale, t } from '../../lib/i18n';
import { clearSession, getSession, signInWithWeb, signOut } from '../../lib/auth';
import {
  ApiRequestError,
  deleteSavedReading,
  getSavedReading,
  listSavedReadings,
  saveSavedReading,
} from '../../lib/readings';
import { useCurrentReading } from '../../lib/current-reading';

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function formatTimestamp(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

function pillarsOf(reading: SavedReading): Array<{ key: 'year' | 'month' | 'day' | 'hour'; stem: string; branch: string }> | null {
  const root = asRecord(reading.payload);
  const result = root ? asRecord(root.result) : null;
  const pillars = result ? asRecord(result.pillars) : null;
  if (!pillars) return null;
  return (['year', 'month', 'day', 'hour'] as const).map((key) => {
    const pillar = asRecord(pillars[key]);
    return {
      key,
      stem: typeof pillar?.stem === 'string' ? pillar.stem : '—',
      branch: typeof pillar?.branch === 'string' ? pillar.branch : '—',
    };
  });
}

export default function MeScreen() {
  const router = useRouter();
  const { current } = useCurrentReading();
  const { auth, saved, subscription: sub } = t;
  const [user, setUser] = useState<MobileUser | null | undefined>(undefined);
  const [readings, setReadings] = useState<SavedReading[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(0);
  const [loadingReadings, setLoadingReadings] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SavedReading | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const working = busy || saving || loadingReadings || busyId !== null;

  const handleSessionExpired = useCallback(async () => {
    await clearSession();
    setUser(null);
    setReadings([]);
    setNextOffset(0);
    setDetail(null);
    setMessage(null);
    setError(auth.sessionExpired);
  }, [auth.sessionExpired]);

  const loadPage = useCallback(async (offset: number) => {
    setLoadingReadings(true);
    setError(null);
    if (offset === 0) setNextOffset(0);
    try {
      const page = await listSavedReadings(offset);
      setReadings((previous) => offset === 0 ? page.readings : appendReadingPage(previous, page.readings));
      setNextOffset(page.nextOffset ?? null);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) {
        await handleSessionExpired();
      } else {
        setError(saved.loadFailed);
      }
    } finally {
      setLoadingReadings(false);
    }
  }, [handleSessionExpired, saved.loadFailed]);

  useEffect(() => {
    let active = true;
    (async () => {
      const sessionUser = await getSession();
      if (!active) return;
      setUser(sessionUser);
      if (sessionUser) await loadPage(0);
    })();
    return () => {
      active = false;
    };
  }, [loadPage]);

  async function login() {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const result = await signInWithWeb(deviceLocale);
      if (result.cancelled) {
        setMessage(auth.loginCancelled);
        return;
      }
      setUser(result.user);
      await loadPage(0);
    } catch {
      setError(auth.loginFailed);
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      await signOut();
      setUser(null);
      setReadings([]);
      setNextOffset(0);
      setDetail(null);
    } catch {
      setError(auth.logoutFailed);
    } finally {
      setBusy(false);
    }
  }

  async function saveCurrent() {
    if (!current) return;
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const reading = await saveSavedReading(current);
      setReadings((prev) => [reading, ...prev]);
      setMessage(saved.savedDone);
      await loadPage(0);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) {
        await handleSessionExpired();
      } else {
        setError(saved.saveFailed);
      }
    } finally {
      setSaving(false);
    }
  }

  async function openReading(id: string) {
    setBusyId(id);
    setError(null);
    try {
      const reading = await getSavedReading(id);
      setDetail(reading);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) {
        await handleSessionExpired();
      } else {
        setError(saved.openFailed);
      }
    } finally {
      setBusyId(null);
    }
  }

  async function removeReading(id: string) {
    setBusyId(id);
    setError(null);
    setMessage(null);
    try {
      await deleteSavedReading(id);
      setReadings((prev) => prev.filter((item) => item.id !== id));
      setDetail((prev) => (prev?.id === id ? null : prev));
      await loadPage(0);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) {
        await handleSessionExpired();
      } else {
        setError(saved.deleteFailed);
      }
    } finally {
      setBusyId(null);
    }
  }

  function confirmDelete(id: string) {
    Alert.alert(saved.deleteConfirm, undefined, [
      { text: saved.cancel, style: 'cancel' },
      { text: saved.delete, style: 'destructive', onPress: () => void removeReading(id) },
    ]);
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>{auth.meTitle}</Text>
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
          <Text style={styles.hint}>{saved.loginRequired}</Text>
          <Pressable style={[styles.button, busy && styles.disabled]} onPress={login} disabled={busy}>
            <Text style={styles.buttonText}>{busy ? auth.loadingAccount : auth.login}</Text>
          </Pressable>
        </View>
      )}

      <Pressable
        style={styles.card}
        accessibilityRole="button"
        onPress={() => router.push('/subscription')}
      >
        <Text style={styles.itemTitle}>{sub.meSectionTitle}</Text>
        <Text style={styles.link}>{sub.viewPlans}</Text>
      </Pressable>

      {user && (
        <>
          <View style={styles.card}>
            <Text style={styles.hint}>{auth.signedInAs}</Text>
            <Text style={styles.name}>{user.name}</Text>
            {user.email && !user.email.endsWith('.invalid') && <Text style={styles.hint}>{user.email}</Text>}
            <Pressable style={[styles.buttonSecondary, working && styles.disabled]} onPress={logout} disabled={working}>
              <Text style={styles.buttonSecondaryText}>{auth.logout}</Text>
            </Pressable>
          </View>

          <Text style={styles.sectionTitle}>{auth.savedCharts}</Text>
          <View style={styles.card}>
            {current ? (
              <>
                <Text style={styles.itemTitle}>{current.title}</Text>
                <Pressable style={[styles.button, working && styles.disabled]} onPress={saveCurrent} disabled={working}>
                  <Text style={styles.buttonText}>{saving ? saved.saving : saved.saveCurrent}</Text>
                </Pressable>
              </>
            ) : (
              <Text style={styles.hint}>{saved.noCurrent}</Text>
            )}
          </View>

          {loadingReadings && <Text style={styles.hint}>{saved.loading}</Text>}
          {!loadingReadings && nextOffset !== 0 && readings.length === 0 && <Text style={styles.hint}>{saved.empty}</Text>}

          {readings.map((reading) => (
            <View key={reading.id} style={styles.card}>
              <Text style={styles.itemTitle}>{reading.title}</Text>
              <Text style={styles.hint}>
                {saved.kinds[reading.kind]} · {formatTimestamp(reading.createdAt)}
              </Text>
              <View style={styles.actions}>
                <Pressable onPress={() => void openReading(reading.id)} disabled={working}>
                  <Text style={styles.link}>{saved.open}</Text>
                </Pressable>
                <Pressable onPress={() => confirmDelete(reading.id)} disabled={working}>
                  <Text style={styles.linkDanger}>{busyId === reading.id ? saved.deleting : saved.delete}</Text>
                </Pressable>
              </View>
            </View>
          ))}

          {!loadingReadings && nextOffset !== null && (
            <Pressable
              style={[styles.buttonSecondary, working && styles.disabled]}
              accessibilityRole="button"
              onPress={() => void loadPage(nextOffset)}
              disabled={working}
            >
              <Text style={styles.buttonSecondaryText}>{nextOffset === 0 ? saved.retryLoad : saved.loadMore}</Text>
            </Pressable>
          )}

          {detail && (
            <View style={styles.detail}>
              <Text style={styles.sectionTitle}>{saved.detailTitle}</Text>
              <Text style={styles.itemTitle}>{detail.title}</Text>
              <Text style={styles.hint}>
                {saved.kinds[detail.kind]} · {formatTimestamp(detail.createdAt)}
              </Text>
              {(() => {
                const pillars = pillarsOf(detail);
                if (!pillars) return null;
                const labels = t.bazi.result;
                return (
                  <View style={styles.pillars}>
                    {pillars.map((pillar) => (
                      <View key={pillar.key} style={styles.pillar}>
                        <Text style={styles.hint}>{labels[pillar.key]}</Text>
                        <Text style={styles.glyph}>{pillar.stem}</Text>
                        <Text style={styles.glyph}>{pillar.branch}</Text>
                      </View>
                    ))}
                  </View>
                );
              })()}
              <Pressable style={styles.linkButton} onPress={() => setDetail(null)}>
                <Text style={styles.link}>{saved.close}</Text>
              </Pressable>
            </View>
          )}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 20, gap: 12 },
  title: { fontSize: 26, fontWeight: '700' },
  sectionTitle: { fontSize: 20, fontWeight: '700', marginTop: 8 },
  card: { borderWidth: 1, borderColor: '#e6dccf', borderRadius: 12, padding: 16, gap: 8 },
  detail: { borderWidth: 1, borderColor: '#7a1f2b', borderRadius: 12, padding: 16, gap: 8 },
  name: { fontSize: 20, fontWeight: '700' },
  itemTitle: { fontSize: 16, fontWeight: '600' },
  hint: { color: '#6f625a' },
  error: { color: '#c62828' },
  rowCenter: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  actions: { flexDirection: 'row', gap: 18, marginTop: 4 },
  link: { color: '#7a1f2b', fontWeight: '600' },
  linkDanger: { color: '#c62828', fontWeight: '600' },
  linkButton: { marginTop: 8 },
  button: { backgroundColor: '#7a1f2b', borderRadius: 24, padding: 12, alignItems: 'center' },
  buttonText: { color: '#fff', fontWeight: '600' },
  buttonSecondary: { borderWidth: 1, borderColor: '#7a1f2b', borderRadius: 24, padding: 10, alignItems: 'center' },
  buttonSecondaryText: { color: '#7a1f2b', fontWeight: '600' },
  disabled: { opacity: 0.6 },
  pillars: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 },
  pillar: { alignItems: 'center', flex: 1 },
  glyph: { fontSize: 26, fontWeight: '700' },
});
