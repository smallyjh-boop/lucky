'use client';

/** 我的账号页的存盘列表：保存当前排盘、打开详情、删除记录 */
import { useEffect, useState } from 'react';
import type { Locale, Messages } from '@lucky/content';
import { appendReadingPage, type SavedReading, type SavedReadingInput, type SavedReadingListPage, type SavedReadingListResponse } from '@lucky/api/readings';
import { clearPendingReading, loadPendingReading } from '@/lib/pending-reading';

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function formatTimestamp(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

function ReadingDetail({ reading, m }: { reading: SavedReading; m: Messages }) {
  const saved = m.saved;
  const resultLabels = m.bazi.result;
  const root = asRecord(reading.payload);
  const input = root ? asRecord(root.input) : null;
  const result = root ? asRecord(root.result) : null;
  const pillars = result ? asRecord(result.pillars) : null;
  const cells = pillars
    ? (['year', 'month', 'day', 'hour'] as const).map((key) => {
        const pillar = asRecord(pillars[key]);
        return {
          key,
          stem: typeof pillar?.stem === 'string' ? pillar.stem : '—',
          branch: typeof pillar?.branch === 'string' ? pillar.branch : '—',
        };
      })
    : null;
  const inputDate = typeof input?.date === 'string' ? input.date : null;
  const inputTime = typeof input?.time === 'string' ? input.time : null;

  return (
    <section className="saved-detail" aria-live="polite">
      <h3>{saved.detailTitle}</h3>
      <p className="profile-name">{reading.title}</p>
      <p className="hint">
        {saved.kinds[reading.kind]} · {formatTimestamp(reading.createdAt)}
      </p>
      {inputDate && (
        <p className="hint">
          {m.bazi.form.date}: {inputDate}
          {inputTime ? ` ${inputTime}` : ''}
        </p>
      )}
      {cells && (
        <table className="pillars saved-pillars">
          <thead>
            <tr>
              <th />
              {cells.map((cell) => (
                <th key={cell.key}>{resultLabels[cell.key]}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row" />
              {cells.map((cell) => (
                <td key={cell.key}>
                  <span className="glyph">{cell.stem}</span>
                </td>
              ))}
            </tr>
            <tr>
              <th scope="row" />
              {cells.map((cell) => (
                <td key={cell.key}>
                  <span className="glyph">{cell.branch}</span>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      )}
    </section>
  );
}

export function SavedReadings({
  locale,
  m,
  initialPage,
}: {
  locale: Locale;
  m: Messages;
  initialPage: SavedReadingListPage | null;
}) {
  const saved = m.saved;
  const [readings, setReadings] = useState<SavedReading[]>(initialPage?.readings ?? []);
  const [nextOffset, setNextOffset] = useState(initialPage ? initialPage.nextOffset : 0);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState<SavedReadingInput | null>(null);
  const [selected, setSelected] = useState<SavedReading | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(initialPage ? null : saved.loadFailed);
  const working = loading || saving || busyId !== null;

  useEffect(() => {
    setPending(loadPendingReading());
  }, []);

  function handleUnauthorized(): boolean {
    window.location.href = `/${locale}/login`;
    return false;
  }

  async function loadPage(offset: number) {
    setLoading(true);
    setError(null);
    if (offset === 0) setNextOffset(0);
    try {
      const res = await fetch(`/api/readings?offset=${offset}`);
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (!res.ok) throw new Error('Could not load readings');
      const page = (await res.json()) as SavedReadingListResponse;
      setReadings((previous) => offset === 0 ? page.readings : appendReadingPage(previous, page.readings));
      setNextOffset(page.nextOffset ?? null);
    } catch {
      setError(saved.loadFailed);
    } finally {
      setLoading(false);
    }
  }

  async function saveCurrent() {
    if (!pending) return;
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const res = await fetch('/api/readings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pending),
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (!res.ok) {
        setError(saved.saveFailed);
        return;
      }
      const data = (await res.json()) as { reading: SavedReading };
      setReadings((prev) => [data.reading, ...prev]);
      clearPendingReading();
      setPending(null);
      setMessage(saved.savedDone);
      await loadPage(0);
    } catch {
      setError(saved.saveFailed);
    } finally {
      setSaving(false);
    }
  }

  async function openReading(id: string) {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/readings/${encodeURIComponent(id)}`);
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (!res.ok) {
        setError(saved.openFailed);
        return;
      }
      const data = (await res.json()) as { reading: SavedReading };
      setSelected(data.reading);
    } catch {
      setError(saved.openFailed);
    } finally {
      setBusyId(null);
    }
  }

  async function removeReading(id: string) {
    if (!window.confirm(saved.deleteConfirm)) return;
    setBusyId(id);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(`/api/readings/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (!res.ok) {
        setError(saved.deleteFailed);
        return;
      }
      setReadings((prev) => prev.filter((item) => item.id !== id));
      setSelected((prev) => (prev?.id === id ? null : prev));
      await loadPage(0);
    } catch {
      setError(saved.deleteFailed);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="saved-section">
      {pending && (
        <div className="saved-pending">
          <p className="hint">{pending.title}</p>
          <button type="button" className="button" onClick={saveCurrent} disabled={working}>
            {saving ? saved.saving : saved.saveCurrent}
          </button>
        </div>
      )}
      {message && <p className="hint">{message}</p>}
      {error && <p className="error">{error}</p>}
      {readings.length === 0 ? (
        !loading && nextOffset !== 0 && <p className="hint">{saved.empty}</p>
      ) : (
        <ul className="saved-list">
          {readings.map((reading) => (
            <li key={reading.id} className="saved-item">
              <div>
                <p className="saved-title">{reading.title}</p>
                <p className="hint">
                  {saved.kinds[reading.kind]} · {formatTimestamp(reading.createdAt)}
                </p>
              </div>
              <div className="saved-actions">
                <button
                  type="button"
                  className="link-button"
                  onClick={() => openReading(reading.id)}
                  disabled={working}
                >
                  {saved.open}
                </button>
                <button
                  type="button"
                  className="link-button danger"
                  onClick={() => removeReading(reading.id)}
                  disabled={working}
                >
                  {busyId === reading.id ? saved.deleting : saved.delete}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {nextOffset !== null && (
        <button type="button" className="button" disabled={working} onClick={() => void loadPage(nextOffset)}>
          {loading ? saved.loading : nextOffset === 0 ? saved.retryLoad : saved.loadMore}
        </button>
      )}
      {selected && (
        <>
          <ReadingDetail reading={selected} m={m} />
          <button type="button" className="link-button" onClick={() => setSelected(null)}>
            {saved.close}
          </button>
        </>
      )}
    </div>
  );
}
