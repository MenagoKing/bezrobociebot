import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { toast } from '../store.ts';
import { Panel, Toggle } from './ui.tsx';

// Ustawienia → Callouty: hamulec auto-calloutów przy dużym spadku ceny (server/src/services/calloutDropGuard.ts).
// Zapis od razu (PUT /api/callout/auto), działa też w trakcie trwającej sesji calloutów.

interface DropGuardCfg {
  enabled: boolean;
  dropPct: number;
  windowMin: number;
  reboundPct: number;
  calmMin: number;
}
interface AutoStatus {
  config: { dropGuard?: DropGuardCfg };
  dropGuard?: { paused: boolean; text: string };
}

const FIELDS: { key: Exclude<keyof DropGuardCfg, 'enabled'>; label: string; unit: string; min: number; max: number; help: string }[] = [
  { key: 'dropPct', label: 'Wstrzymaj przy spadku o', unit: '%', min: 5, max: 90, help: 'od najwyższej ceny z okna poniżej' },
  { key: 'windowMin', label: 'Szczyt z ostatnich', unit: 'min', min: 10, max: 1440, help: 'starszy szczyt się nie liczy' },
  { key: 'reboundPct', label: 'Wznów po odbiciu o', unit: '%', min: 1, max: 200, help: 'od najniższej ceny po wstrzymaniu' },
  { key: 'calmMin', label: 'i bez nowego dołka przez', unit: 'min', min: 1, max: 720, help: 'potwierdzenie, że cena przestała spadać' },
];

export function CalloutDropGuardSettings() {
  const [st, setSt] = useState<AutoStatus | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const load = (r: AutoStatus) => {
    setSt(r);
    const g = r.config.dropGuard;
    if (g) setDraft(Object.fromEntries(FIELDS.map((f) => [f.key, String(g[f.key])])));
  };
  useEffect(() => {
    void api
      .get<AutoStatus>('/api/callout/auto')
      .then(load)
      .catch((e) => toast((e as Error).message, 'error'));
  }, []);
  const save = async (patch: Partial<DropGuardCfg>, msg: string) => {
    try {
      load(await api.put<AutoStatus>('/api/callout/auto', { dropGuard: patch }));
      toast(msg, 'ok');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  if (!st) return <div className="muted">Wczytuję…</div>;
  const g = st.config.dropGuard;
  if (!g) return <div className="muted">Serwer nie ma jeszcze hamulca spadku — odśwież po restarcie bota.</div>;
  const parsed = (k: string) => Number((draft[k] ?? '').replace(',', '.'));
  const changed = FIELDS.filter((f) => parsed(f.key) !== g[f.key]);
  const bad = FIELDS.filter((f) => {
    const v = parsed(f.key);
    return !Number.isFinite(v) || v < f.min || v > f.max;
  });
  return (
    <Panel
      title="Hamulec spadku ceny · pump.fun i GMGN"
      info={
        <>
          Gdy cena tokena mocno spada, nowe auto-callouty na pump.fun i GMGN są wstrzymane — pozycje kupowane pod nie traciłyby najwięcej
          (9–10.12: 632 callouty w trakcie zjazdu Xanai, ok. $570 straty). Wracają same, gdy cena odbije od dołka i przestanie spadać. Trwające
          publikacje kończą się normalnie. FOMO hamulec nie dotyczy — publikuje dalej.
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Toggle checked={g.enabled} onChange={(v) => void save({ enabled: v }, v ? 'Hamulec spadku włączony' : 'Hamulec spadku wyłączony')} label={g.enabled ? 'Włączony' : 'Wyłączony'} />
        {st.dropGuard && <div className={`small ${st.dropGuard.paused ? 'warn-text' : 'muted'}`}>{st.dropGuard.text}</div>}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 10, opacity: g.enabled ? 1 : 0.55 }}>
          {FIELDS.map((f) => (
            <label key={f.key} style={{ display: 'grid', gap: 4 }}>
              <span className="small">{f.label}</span>
              <span className="row" style={{ gap: 6 }}>
                <input
                  className="mono"
                  style={{ width: 90 }}
                  inputMode="decimal"
                  value={draft[f.key] ?? ''}
                  disabled={!g.enabled}
                  onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                  aria-label={`${f.label} (${f.unit})`}
                />
                <span className="muted">{f.unit}</span>
              </span>
              <span className="small faint">{f.help} · {f.min}–{f.max}</span>
            </label>
          ))}
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button
            className="btn btn-sm btn-primary"
            disabled={!g.enabled || !changed.length || bad.length > 0}
            onClick={() => void save(Object.fromEntries(changed.map((f) => [f.key, parsed(f.key)])) as Partial<DropGuardCfg>, 'Zapisano progi hamulca')}
          >
            Zapisz progi
          </button>
          {bad.length > 0 && <span className="warn-text small">poza zakresem: {bad.map((f) => f.label.toLowerCase()).join(', ')}</span>}
        </div>
      </div>
    </Panel>
  );
}
