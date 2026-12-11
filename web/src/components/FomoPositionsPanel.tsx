import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { toast } from '../store.ts';
import { Badge, InfoTip, Panel } from './ui.tsx';

// Callout → FOMO: tryb „pozycje trzymane dłużej” (managed) — ustawienia i podgląd pozycji. Serwer: services/fomoPositions.ts.

type HoldMode = 'sell' | 'timed' | 'hold' | 'managed';
interface FomoCfg {
  holdMode: HoldMode;
  buyMinUsd: number;
  buyMaxUsd: number;
  holdMinMinutes: number;
  holdMaxMinutes: number;
  stopLossPct: number;
  trailingPct: number;
  exitGapMinSec: number;
  exitGapMaxSec: number;
  belowMin: 'topup' | 'reopen';
}
interface AutoStatus {
  config: { enabled: boolean; platforms: { fomo: FomoCfg } };
}
interface OpenPos {
  walletId: number;
  label: string;
  openedAt: number;
  sellAt: number;
  investedUsd: number;
  valueUsd: number | null;
  pnlPct: number | null;
  theses: number;
  topUps: number;
  selling: boolean;
  exitReason: string | null;
}
interface ClosedPos {
  walletId: number;
  label: string;
  openedAt: number;
  closedAt: number;
  reason: string;
  investedUsd: number;
  proceedsUsd: number | null;
  resultUsd: number | null;
  theses: number;
}
interface PosStatus {
  managed: boolean;
  open: OpenPos[];
  closed: ClosedPos[];
  summary: { open: number; investedUsd: number; valueUsd: number; closed: number; resultUsd: number };
}

type NumKey = 'buyMinUsd' | 'buyMaxUsd' | 'holdMinMinutes' | 'holdMaxMinutes' | 'stopLossPct' | 'trailingPct' | 'exitGapMinSec' | 'exitGapMaxSec';
const FIELDS: { title: string; hint: string; unit: string; keys: [NumKey, NumKey] | [NumKey] }[] = [
  { title: 'Wielkość pozycji', hint: 'Kwota zakupu losowana z zakresu. Thesis widać w feedzie od ok. $10 — zostaw zapas na spadek ceny.', unit: '$', keys: ['buyMinUsd', 'buyMaxUsd'] },
  { title: 'Czas trzymania', hint: 'Losowo z zakresu. Potem pozycja jest sprzedawana, a konto otworzy nową, gdy przyjdzie jego kolej.', unit: 'min', keys: ['holdMinMinutes', 'holdMaxMinutes'] },
  { title: 'Stop-loss', hint: 'Sprzedaż, gdy cena spadnie o tyle od ceny wejścia. 0 = wyłączony.', unit: '%', keys: ['stopLossPct'] },
  { title: 'Trailing stop', hint: 'Gdy token urósł: sprzedaż, gdy cena spadnie o tyle od szczytu. 0 = wyłączony.', unit: '%', keys: ['trailingPct'] },
  { title: 'Odstęp między wyjściami', hint: 'Planowe wyjścia kont po kolei, z losowym odstępem (żeby nie zrobić dumpu). Stop-loss sprzedaje od razu.', unit: 's', keys: ['exitGapMinSec', 'exitGapMaxSec'] },
];

const usd = (v: number | null) => (v === null ? '—' : `${v < 0 ? '−' : ''}$${Math.abs(v).toFixed(2)}`);
const hm = (t: number) => new Date(t).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });

export function FomoPositionsPanel() {
  const [st, setSt] = useState<AutoStatus | null>(null);
  const [pos, setPos] = useState<PosStatus | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [now, setNow] = useState(Date.now());

  const loadPos = () =>
    api
      .get<PosStatus>('/api/callout/fomo/positions')
      .then(setPos)
      .catch(() => {});
  useEffect(() => {
    void api
      .get<AutoStatus>('/api/callout/auto')
      .then(setSt)
      .catch((e) => toast((e as Error).message, 'error'));
    void loadPos();
    const i = setInterval(() => {
      void loadPos();
      setNow(Date.now());
    }, 5000);
    return () => clearInterval(i);
  }, []);

  const save = async (fomo: Partial<FomoCfg>, msg: string) => {
    try {
      const r = await api.put<AutoStatus>('/api/callout/auto', { platforms: { fomo } });
      setSt(r);
      setDraft({});
      toast(msg, 'ok');
      void loadPos();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  if (!st) return <div className="muted">Wczytuję…</div>;
  const fomo = st.config.platforms.fomo;
  const managed = fomo.holdMode === 'managed';
  const val = (k: NumKey) => draft[k] ?? String(fomo[k]);
  const dirty = Object.keys(draft).length > 0;
  const parsed: Partial<FomoCfg> = {};
  let bad = false;
  for (const [k, v] of Object.entries(draft)) {
    const n = Number(v.replace(',', '.'));
    if (!Number.isFinite(n) || n < 0) bad = true;
    else (parsed as Record<string, number>)[k] = n;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Panel
        title="FOMO — pozycje trzymane dłużej"
        info="Konto trzyma pozycję przez podany czas i dopisuje do niej kolejne Thesis, gdy kolejka przejdzie przez pozostałe konta FOMO. Mniej kupowania i sprzedawania = mniej opłat, a GMGN ma czas zaczytać callout."
        actions={
          <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
            <Badge tone={managed ? 'green' : 'gray'} dot>
              {managed ? 'włączone' : 'wyłączone'}
            </Badge>
            <input
              type="checkbox"
              checked={managed}
              onChange={(e) => void save({ holdMode: e.target.checked ? 'managed' : 'timed' }, e.target.checked ? 'FOMO: trzymanie pozycji włączone' : 'FOMO: wrócono do trybu „trzymaj przez czas”')}
            />
          </label>
        }
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}>
          {FIELDS.map((f) => (
            <div key={f.title} className="panel" style={{ margin: 0, padding: '12px 14px' }}>
              <div className="row" style={{ gap: 6 }}>
                <b>{f.title}</b>
                <InfoTip>{f.hint}</InfoTip>
              </div>
              <div className="row" style={{ gap: 6, margin: '8px 0' }}>
                {f.keys.map((k, i) => (
                  <span key={k} className="row" style={{ gap: 6 }}>
                    {i > 0 && <span className="muted">–</span>}
                    <input className="mono" style={{ width: 70 }} inputMode="decimal" value={val(k)} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} aria-label={`${f.title} ${i ? 'do' : 'od'}`} />
                  </span>
                ))}
                <span className="muted">{f.unit}</span>
              </div>
            </div>
          ))}
          <div className="panel" style={{ margin: 0, padding: '12px 14px' }}>
            <div className="row" style={{ gap: 6 }}>
              <b>Pozycja spadła poniżej ~$10</b>
              <InfoTip>Poniżej progu Thesis nie jest widoczny w feedzie. Dokupienie jest tańsze — sprawdź, czy po nim callout pokazuje się na FOMO i GMGN.</InfoTip>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, margin: '8px 0' }}>
              {(
                [
                  ['topup', 'Dokup przy następnym Thesis'],
                  ['reopen', 'Sprzedaj i otwórz nową'],
                ] as const
              ).map(([id, label]) => (
                <label key={id} className="row" style={{ gap: 6, cursor: 'pointer' }}>
                  <input type="radio" name="fomo-below" checked={fomo.belowMin === id} onChange={() => void save({ belowMin: id }, `FOMO: ${label.toLowerCase()}`)} />
                  {label}
                </label>
              ))}
            </div>
          </div>
        </div>
        <div className="row" style={{ gap: 8, marginTop: 12 }}>
          <button className="btn btn-primary" disabled={!dirty || bad} onClick={() => void save(parsed, 'Zapisano ustawienia FOMO')}>
            Zapisz
          </button>
          {dirty && (
            <button className="btn btn-ghost" onClick={() => setDraft({})}>
              Anuluj
            </button>
          )}
          {bad && <span className="warn-text small">wpisz liczby ≥ 0</span>}
        </div>
      </Panel>

      <Panel
        title={`Otwarte pozycje · ${pos?.summary.open ?? 0}`}
        info="Cena sprawdzana co 5 s. Stop-loss i trailing sprzedają od razu, koniec czasu i zmiana tokena — po kolei z odstępem."
        actions={
          pos && pos.open.length > 0 ? (
            <button
              className="btn btn-sm btn-ghost"
              onClick={() => {
                if (!confirm('Zamknąć wszystkie pozycje FOMO? Sprzedaż pójdzie po kolei, z odstępem.')) return;
                void api.post<PosStatus>('/api/callout/fomo/positions/close-all').then((r) => setPos({ ...r, managed: pos.managed }));
              }}
            >
              Zamknij wszystkie
            </button>
          ) : null
        }
      >
        {pos && pos.open.length > 0 && (
          <div className="small muted" style={{ marginBottom: 8 }}>
            Zainwestowane {usd(pos.summary.investedUsd)} · wartość ok. {usd(pos.summary.valueUsd)}
          </div>
        )}
        {!pos || pos.open.length === 0 ? (
          <div className="muted">Brak otwartych pozycji.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Konto</th>
                <th>Wejście</th>
                <th>Wartość</th>
                <th>Wynik</th>
                <th>Thesis</th>
                <th>Wyjście</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {pos.open.map((p) => (
                <tr key={p.walletId}>
                  <td>
                    <b>{p.label}</b>
                    <div className="small muted">od {hm(p.openedAt)}</div>
                  </td>
                  <td className="mono">{usd(p.investedUsd)}</td>
                  <td className="mono">{usd(p.valueUsd)}</td>
                  <td className="mono" style={{ color: p.pnlPct === null ? undefined : p.pnlPct < 0 ? 'var(--red)' : 'var(--green)' }}>
                    {p.pnlPct === null ? '—' : `${p.pnlPct > 0 ? '+' : ''}${p.pnlPct.toFixed(1)}%`}
                  </td>
                  <td className="mono">
                    {p.theses}
                    {p.topUps ? <span className="small muted"> (+{p.topUps} dok.)</span> : null}
                  </td>
                  <td className="small">
                    {p.selling ? <Badge tone="amber">sprzedaję…</Badge> : p.exitReason ? <span className="warn-text">{p.exitReason}</span> : <>o {hm(p.sellAt)} <span className="muted">(za {Math.max(0, Math.round((p.sellAt - now) / 60000))} min)</span></>}
                  </td>
                  <td>
                    <button
                      className="btn btn-sm btn-ghost"
                      disabled={p.selling}
                      onClick={() => void api.post<PosStatus>(`/api/callout/fomo/positions/${p.walletId}/close`).then((r) => setPos({ ...r, managed: pos.managed }), (e) => toast((e as Error).message, 'error'))}
                    >
                      Zamknij
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      <Panel title={`Zamknięte · ${pos?.summary.closed ?? 0}`} info="Wynik = to, co wróciło ze sprzedaży (po gazie), minus kwota zakupów.">
        {pos && pos.closed.length > 0 && (
          <div className="small" style={{ marginBottom: 8 }}>
            Łączny wynik: <b style={{ color: pos.summary.resultUsd < 0 ? 'var(--red)' : 'var(--green)' }}>{usd(pos.summary.resultUsd)}</b>
          </div>
        )}
        {!pos || pos.closed.length === 0 ? (
          <div className="muted">Jeszcze nic nie zamknięto.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Konto</th>
                <th>Czas</th>
                <th>Zakup</th>
                <th>Wróciło</th>
                <th>Wynik</th>
                <th>Thesis</th>
                <th>Powód</th>
              </tr>
            </thead>
            <tbody>
              {pos.closed.slice(0, 50).map((c) => (
                <tr key={`${c.walletId}-${c.closedAt}`}>
                  <td>{c.label}</td>
                  <td className="small">
                    {hm(c.openedAt)}–{hm(c.closedAt)}
                  </td>
                  <td className="mono">{usd(c.investedUsd)}</td>
                  <td className="mono">{usd(c.proceedsUsd)}</td>
                  <td className="mono" style={{ color: c.resultUsd === null ? undefined : c.resultUsd < 0 ? 'var(--red)' : 'var(--green)' }}>
                    {usd(c.resultUsd)}
                  </td>
                  <td className="mono">{c.theses}</td>
                  <td className="small muted">{c.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}
