import { useEffect, useRef, useState, type ReactNode } from 'react';
import { type ExecutionMode, type MarketSnapshot, type TacticId, type TacticSet, type TradingConfig, type SessionWalletTier, type WalletTier } from '../../../shared/types.ts';
import { DEFAULT_TACTICS } from '../../../shared/tactics.ts';
import { api } from '../api.ts';
import { toast, useStore } from '../store.ts';
import { ActionButton, Panel } from './ui.tsx';

/**
 * Taktyka = zestaw reguł wejścia i wyjścia (zapisany w ustawieniach „tactics”, edytowalny w zakładce Strategia).
 * Kwoty transakcji i limity ryzyka zostają takie, jak w Ustawieniach — taktyka zmienia tylko to, KIEDY bot kupuje i sprzedaje.
 */
export interface TacticMeta {
  id: TacticId;
  name: string;
  desc: string;
  icon: ReactNode;
}
export interface Tactic extends TacticMeta {
  set: TacticSet;
}

const ico = (d: ReactNode) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);

export const TACTIC_META: TacticMeta[] = [
  {
    id: 'counterflow',
    name: 'Kontra',
    desc: 'Patrzy na żywo na transakcje na rynku: gdy kilka osób sprzedaje, kupuje losową kwotę; gdy kilka osób kupuje, sprzedaje pozycję na plusie. TP i SL wylicza sam na bieżąco.',
    icon: ico(<path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3" />),
  },
];

/** Krótki opis reguł taktyki do karty Playzone. */
export function tacticMeta(set: TacticSet): string {
  const hold = `trzyma ${Math.round(set.minHoldSeconds / 60) || '<1'}–${Math.round(set.maxHoldSeconds / 60)} min`;
  if (set.entryMode === 'counterflow') return `TP/SL dynamiczne · reaguje na ${set.flowTriggerCount} transakcje ≥${set.flowMinTradeUsd}$ z rzędu · ${hold}`;
  return `${set.takeProfitPct > 0 ? `TP ${set.takeProfitPct}%` : `trailing ${set.trailingStopPct}%`} · SL ${set.stopLossPct}% · ${hold}`;
}

/** Taktyki z bieżącymi ustawieniami z serwera. */
export function useTactics(): Tactic[] {
  // zapas: serwer sprzed aktualizacji nie wysyła jeszcze taktyk
  const sets = useStore((s) => s.settings.tactics) ?? DEFAULT_TACTICS;
  return TACTIC_META.map((m) => ({ ...m, set: sets[m.id] }));
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Czy ustawienia bota są dokładnie ustawieniami danej taktyki. */
export function matchesTactic(t: TradingConfig, set: TacticSet): boolean {
  return (Object.keys(set) as (keyof TacticSet)[]).every((k) => {
    const a = t[k];
    const b = set[k];
    return Array.isArray(a) && Array.isArray(b) ? sameList(a, b) : a === b;
  });
}

/** Która taktyka odpowiada bieżącym ustawieniom (null = ustawienia własne). */
export function activeTactic(t: TradingConfig, tactics: Tactic[]): TacticId | null {
  return tactics.find((tac) => matchesTactic(t, tac.set))?.id ?? null;
}

/** Ustawienia startu sesji — gdy Playzone jest na ekranie przed uruchomieniem bota. */
export interface PlayzoneLaunch {
  tokenSymbol: string;
  isSolana: boolean;
  chainLabel: string;
  nativeSymbol: string;
  mode: ExecutionMode;
  setMode: (m: ExecutionMode) => void;
  capital: number;
  setCapital: (v: number) => void;
  /** portfele sesji: zwykłe albo premium — z nich idzie handel i callouty */
  walletTier: SessionWalletTier;
  setWalletTier: (t: SessionWalletTier) => void;
  /** liczba włączonych portfeli każdego poziomu w sieci tokena (null = lista jeszcze się wczytuje) */
  tierCounts: Record<WalletTier, number> | null;
  /** tylko konta jednej platformy — bot handluje (i robi callouty) wyłącznie z nich */
  walletPlatform?: 'all' | 'pumpfun' | 'gmgn' | 'fomo';
  setWalletPlatform?: (p: 'all' | 'pumpfun' | 'gmgn' | 'fomo') => void;
  /** liczba włączonych portfeli wg platformy (null = lista się wczytuje) */
  platformCounts?: Record<'all' | 'pumpfun' | 'gmgn' | 'fomo', number> | null;
  phrase: string;
  setPhrase: (v: string) => void;
  liveEnabled: boolean;
  confirmPhrase: string;
  /** bieżące dane rynku tokena (podgląd przed startem) — do ostrzeżenia o cichym tokenie */
  snapshot?: MarketSnapshot | null;
  /** uruchamia sesję (ustawienia taktyki są już zapisane) */
  onStart: () => Promise<unknown>;
}

/**
 * Playzone: wybór taktyki bota + Start / Zatrzymaj.
 * Bez sesji (launch) Start zapisuje taktykę i uruchamia sesję; w sesji wznawia albo zmienia taktykę.
 */
export function Playzone({ launch }: { launch?: PlayzoneLaunch }) {
  const session = useStore((s) => s.session);
  const trading = useStore((s) => s.settings.trading);
  const tactics = useTactics();
  const active = activeTactic(trading, tactics);
  const [picked, setPicked] = useState<TacticId | null>(active ?? 'counterflow');
  const tactic = tactics.find((t) => t.id === picked) ?? null;
  const inSession = !!session && !launch;
  const running = inSession && session.status === 'running';
  const stopping = inSession && session.status === 'stopping';
  const changed = !!tactic && tactic.id !== active;
  const launchReady = !launch || launch.mode !== 'live' || launch.phrase === launch.confirmPhrase;

  const start = async () => {
    if (tactic && changed) await api.put('/api/settings/trading', { ...trading, ...tactic.set });
    if (launch) {
      await launch.onStart();
      toast(`Sesja rozpoczęta — taktyka: ${tactic?.name ?? 'własne ustawienia'}`, 'ok');
      return;
    }
    if (!running) await api.post('/api/session/resume');
    toast(running ? `Taktyka: ${tactic?.name}` : `Bot handluje — taktyka: ${tactic?.name ?? 'własne ustawienia'}`, 'ok');
  };
  // Zatrzymaj: pierwsze kliknięcie uzbraja przycisk, drugie wstrzymuje bota i sprzedaje wszystkie pozycje
  const [confirmStop, setConfirmStop] = useState(false);
  useEffect(() => {
    if (!confirmStop) return;
    const t = setTimeout(() => setConfirmStop(false), 6000);
    return () => clearTimeout(t);
  }, [confirmStop]);
  useEffect(() => {
    if (!running) setConfirmStop(false);
  }, [running]);
  // chwila uzbrojenia: drugie kliknięcie szybszego dwukliku nie może od razu potwierdzić sprzedaży wszystkiego
  const armedAt = useRef(0);
  const stop = async () => {
    if (!confirmStop) {
      armedAt.current = Date.now();
      setConfirmStop(true);
      return;
    }
    if (Date.now() - armedAt.current < 700) return;
    setConfirmStop(false);
    await api.post('/api/session/pause');
    const orders = await api.post<unknown[]>('/api/commands/sell-all');
    const n = Array.isArray(orders) ? orders.length : 0;
    toast(n > 0 ? `Bot zatrzymany — sprzedaję ${n} ${n === 1 ? 'pozycję' : 'pozycji'} po cenie rynkowej` : 'Bot zatrzymany — nie było otwartych pozycji', 'ok');
  };

  return (
    <Panel
      title="Playzone"
      actions={
        <span className={`pz-state ${running ? 'on' : ''}`}>
          <span className="pz-dot" />
          {launch ? 'Gotowy do startu' : stopping ? 'Kończenie sesji…' : running ? 'Bot handluje' : 'Bot zatrzymany'}
        </span>
      }
    >
      {tactics.length > 1 && <div className="pz-label">Wybierz taktykę</div>}
      <div className={`pz-top${tactics.length > 1 ? '' : ' solo'}`}>
      {tactics.length > 1 && (
      <div className="pz-grid" role="radiogroup" aria-label="Taktyka bota">
        {tactics.map((t) => (
          <button key={t.id} type="button" role="radio" aria-checked={picked === t.id} disabled={stopping} className={`pz-card${picked === t.id ? ' on' : ''}`} onClick={() => setPicked(t.id)}>
            <span className="pz-card-top">
              <span className="pz-ico">{t.icon}</span>
              <b>{t.name}</b>
              {active === t.id && <span className="pz-badge">{launch ? 'zapisana' : 'aktywna'}</span>}
            </span>
            <span className="pz-desc">{t.desc}</span>
            <span className="pz-meta">{tacticMeta(t.set)}</span>
          </button>
        ))}
      </div>
      )}
      <div className="pz-controls">
        <ActionButton className="pz-big pz-start" disabled={stopping || !launchReady || (running && !changed)} onClick={start}>
          <span className="pz-big-ico" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" /></svg>
          </span>
          <span className="pz-big-text">
            <b>{launch ? 'Start' : running && changed ? 'Zmień taktykę' : 'Start'}</b>
            <span>{launch ? `na ${launch.tokenSymbol}` : running && !changed ? 'bot już handluje' : 'bot zaczyna handlować'}</span>
          </span>
        </ActionButton>
        <ActionButton className={`pz-big pz-stop${confirmStop ? ' confirm' : ''}`} disabled={stopping || !running} onClick={stop} title={launch ? 'Dostępne po uruchomieniu bota' : undefined}>
          <span className="pz-big-ico" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="4" width="5" height="16" rx="1.2" /><rect x="14" y="4" width="5" height="16" rx="1.2" /></svg>
          </span>
          <span className="pz-big-text">
            <b>{confirmStop ? 'Na pewno?' : 'Zatrzymaj'}</b>
            <span>{confirmStop ? 'sprzeda wszystko — możliwa strata' : running ? 'i sprzedaj wszystkie pozycje' : 'bot nie handluje'}</span>
          </span>
        </ActionButton>
      </div>
      </div>

      {launch && (
        <div className="pz-launch">
          <div className="col" style={{ gap: 6 }}>
            <span className="pz-label" style={{ margin: 0 }}>
              Tryb
            </span>
            <div className="seg">
              <button className={launch.mode === 'paper' ? 'on' : ''} onClick={() => launch.setMode('paper')}>
                Paper (symulacja)
              </button>
              <button
                className={launch.mode === 'live' ? 'on' : ''}
                disabled={!launch.liveEnabled}
                title={!launch.liveEnabled ? 'Wyłączone na serwerze (LIVE_TRADING_ENABLED)' : ''}
                onClick={() => launch.setMode('live')}
              >
                Live (prawdziwe środki)
              </button>
            </div>
          </div>
          <div className="col" style={{ gap: 6 }}>
            <span className="pz-label" style={{ margin: 0 }} title="Sesja handluje tylko portfelami wybranego rodzaju — z nich też losowane są konta do calloutów. „Oba”: zwykłe i premium naraz, każde z własnymi kwotami i limitami (Ustawienia → Handel / Ryzyko). Sygnały i czasy trzymania są wspólne.">
              Portfele
            </span>
            <div className="seg" role="radiogroup" aria-label="Portfele sesji">
              {(['standard', 'premium', 'all'] as const).map((t) => {
                const counts = launch.tierCounts;
                const count = counts ? (t === 'all' ? counts.standard + counts.premium : counts[t]) : null;
                // „oba” ma sens dopiero, gdy są portfele obu poziomów
                const disabled = counts ? (t === 'all' ? counts.standard === 0 || counts.premium === 0 : count === 0) : false;
                const label = t === 'premium' ? 'Premium' : t === 'all' ? 'Oba' : 'Zwykłe';
                return (
                  <button
                    key={t}
                    role="radio"
                    aria-checked={launch.walletTier === t}
                    className={launch.walletTier === t ? 'on' : ''}
                    disabled={disabled}
                    title={
                      disabled
                        ? t === 'all'
                          ? 'Potrzebne są włączone portfele zwykłe i premium w tej sieci (Konta → Portfele handlowe)'
                          : `Brak włączonych portfeli ${t === 'premium' ? 'premium' : 'zwykłych'} w tej sieci (Konta → Portfele handlowe)`
                        : t === 'all'
                          ? 'Zwykłe i premium naraz — każde z własnymi kwotami i limitami'
                          : ''
                    }
                    onClick={() => launch.setWalletTier(t)}
                  >
                    {label}
                    {count !== null ? ` · ${count}` : ''}
                  </button>
                );
              })}
            </div>
          </div>
          {launch.setWalletPlatform && (
            <div className="col" style={{ gap: 6 }}>
              <span className="pz-label" style={{ margin: 0 }} title="Bot handluje tylko portfelami kont wybranej platformy (Konta → ✎ → Platforma) — z nich też idą callouty sesji. „Wszystkie”: bez ograniczenia.">
                Platforma
              </span>
              <div className="seg" role="radiogroup" aria-label="Platforma kont sesji">
                {(['all', 'pumpfun', 'gmgn', 'fomo'] as const).map((p) => {
                  const count = launch.platformCounts ? launch.platformCounts[p] : null;
                  const disabled = p !== 'all' && count === 0;
                  const label = p === 'all' ? 'Wszystkie' : p === 'pumpfun' ? 'pump.fun' : p === 'gmgn' ? 'GMGN' : 'FOMO';
                  return (
                    <button
                      key={p}
                      role="radio"
                      aria-checked={(launch.walletPlatform ?? 'all') === p}
                      className={(launch.walletPlatform ?? 'all') === p ? 'on' : ''}
                      disabled={disabled}
                      title={disabled ? 'Brak włączonych portfeli tej platformy w tej sieci i rodzaju' : ''}
                      onClick={() => launch.setWalletPlatform!(p)}
                    >
                      {label}
                      {count !== null ? ` · ${count}` : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {launch.mode === 'paper' && (
            <label className="field" style={{ width: 190, margin: 0 }}>
              <span className="pz-label" style={{ margin: 0 }}>
                Kapitał symulacyjny
              </span>
              <div className="input-unit">
                <input type="number" className="mono" step="0.1" min="0.1" value={launch.capital} onChange={(e) => launch.setCapital(Number(e.target.value))} />
                <span>USD</span>
              </div>
            </label>
          )}
        </div>
      )}
      {launch?.mode === 'live' && (
        <div className="warn-box col" style={{ marginTop: 12 }}>
          <span className="small">
            <b>Live — prawdziwe środki.</b> Aby potwierdzić, wpisz: <code>{launch.confirmPhrase}</code>
          </span>
          <input className="mono" value={launch.phrase} onChange={(e) => launch.setPhrase(e.target.value)} placeholder={launch.confirmPhrase} />
        </div>
      )}

    </Panel>
  );
}
