import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { toast } from '../store.ts';
import { Panel } from './ui.tsx';

// Ustawienia → Callouty: co bot robi z pozycją FOMO po opublikowanym Thesis. Zapis od razu (PUT /api/callout/auto),
// działa także w trakcie trwającej sesji calloutów — następny callout bierze już nową wartość.

type HoldMode = 'sell' | 'timed' | 'hold' | 'managed';
interface FomoCfg {
  holdMode?: HoldMode;
  holdSeconds?: number;
  sellOnPage?: boolean;
  buyMinUsd?: number;
  buyMaxUsd?: number;
}
interface AutoStatus {
  config: { enabled: boolean; platforms: { fomo: FomoCfg } };
}

/** Zalecane (11.12): zakup pod Thesis dokładnie za minimum widoczności FOMO ($10), a nie $12–15. */
const RECOMMENDED: FomoCfg = { buyMinUsd: 10, buyMaxUsd: 10 };

const OPTIONS: [HoldMode, string, string][] = [
  ['sell', 'Sprzedaj od razu', 'Pieniądze wracają od razu, ale FOMO oznacza thesis jako „Closed”, a feed GMGN go nie pokazuje.'],
  ['timed', 'Trzymaj przez określony czas', 'Pozycja zostaje na koncie przez podany czas (thesis widać na FOMO i w feedzie GMGN), potem bot ją sprzedaje.'],
  ['managed', 'Trzymaj dłużej ze stop-lossem', 'Pozycja trzymana 20–40 min, kolejne Thesis dopisywane do niej, stop-loss i trailing. Ustawienia: Callout → FOMO pozycje.'],
  ['hold', 'Trzymaj zawsze', 'Pozycja zostaje na koncie na stałe — callout cały czas widoczny, ale kwota zakupu zostaje w tokenie.'],
];

export function CalloutHoldSettings() {
  const [st, setSt] = useState<AutoStatus | null>(null);
  const [secs, setSecs] = useState('15');
  useEffect(() => {
    void api
      .get<AutoStatus>('/api/callout/auto')
      .then((r) => {
        setSt(r);
        setSecs(String(r.config.platforms.fomo.holdSeconds ?? 15));
      })
      .catch((e) => toast((e as Error).message, 'error'));
  }, []);
  const save = async (fomo: FomoCfg, msg: string) => {
    try {
      const r = await api.put<AutoStatus>('/api/callout/auto', { platforms: { fomo } });
      setSt(r);
      setSecs(String(r.config.platforms.fomo.holdSeconds ?? 15));
      toast(msg, 'ok');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  if (!st) return <div className="muted">Wczytuję…</div>;
  const fomo = st.config.platforms.fomo;
  const mode = fomo.holdMode ?? 'timed';
  const isRecommended = fomo.buyMinUsd === RECOMMENDED.buyMinUsd && fomo.buyMaxUsd === RECOMMENDED.buyMaxUsd;
  const current = fomo.holdSeconds ?? 15;
  const n = Math.round(Number(secs.replace(',', '.')));
  const secsOk = Number.isFinite(n) && n >= 5 && n <= 86400;
  return (
    <Panel
      title="FOMO — pozycja po calloucie"
      info={
        <>
          Bot kupuje pozycję na FOMO pod każdy Thesis. Feed GMGN pokazuje callouty z FOMO tylko kont, które trzymają token. Zmiana działa od razu, także w trakcie sesji calloutów.
          {st.config.enabled ? ' Sesja calloutów jest teraz włączona.' : ''}
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {OPTIONS.map(([id, label, desc]) => (
          <label key={id} className={`panel`} style={{ display: 'flex', gap: 12, padding: '12px 14px', cursor: 'pointer', borderColor: mode === id ? 'var(--accent)' : undefined, margin: 0 }}>
            <input type="radio" name="fomo-hold" checked={mode === id} onChange={() => void save({ holdMode: id }, `FOMO: ${label.toLowerCase()}`)} />
            <span style={{ flex: 1 }}>
              <b>{label}</b>
              <div className="small muted">{desc}</div>
              {id === 'timed' && mode === 'timed' && (
                <div className="row" style={{ gap: 8, marginTop: 8 }} onClick={(e) => e.preventDefault()}>
                  <input className="mono" style={{ width: 90 }} inputMode="numeric" value={secs} onChange={(e) => setSecs(e.target.value)} aria-label="Ile sekund trzymać pozycję FOMO" />
                  <span className="muted">sekund</span>
                  <button className="btn btn-sm btn-primary" disabled={!secsOk || n === current} onClick={() => void save({ holdSeconds: n }, `FOMO: trzymam pozycję ${n} s`)}>
                    Zapisz
                  </button>
                  {!secsOk && <span className="warn-text small">od 5 do 86400 s</span>}
                  {secsOk && n !== current && <span className="small muted">teraz: {current} s</span>}
                </div>
              )}
              {id === 'sell' && mode === 'sell' && (
                <div className="row small" style={{ gap: 6, marginTop: 8 }} onClick={(e) => e.stopPropagation()}>
                  <input type="checkbox" checked={!!fomo.sellOnPage} onChange={(e) => void save({ sellOnPage: e.target.checked }, e.target.checked ? 'Sprzedaż na stronie fomo (do cash)' : 'Sprzedaż na łańcuchu')} />
                  sprzedawaj na stronie fomo (pieniądze wracają do cash zamiast jako BNB)
                </div>
              )}
            </span>
          </label>
        ))}
        <div className="row" style={{ gap: 8 }}>
          <button
            className="btn btn-sm"
            disabled={isRecommended}
            onClick={() => void save(RECOMMENDED, 'FOMO: zakup pod Thesis za $10')}
          >
            Ustaw zalecane
          </button>
          <span className="small muted">
            {isRecommended
              ? 'Zalecane ustawienia są włączone.'
              : 'Zakup FOMO pod Thesis dokładnie za $10 (minimum widoczności), zamiast $12–15.'}
          </span>
        </div>
      </div>
    </Panel>
  );
}
