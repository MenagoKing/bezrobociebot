import { useEffect, useState, type ReactNode } from 'react';
import { SCREEN_KEY, api, myScreen } from './api.ts';
import { Toasts } from './components/ui.tsx';
import type { SessionStats } from '../../shared/types.ts';
import { fmtPct, fmtSol, fmtUsd } from './format.ts';
import { Account } from './pages/Account.tsx';
import { Callout } from './pages/Callout.tsx';
import { Funds } from './pages/Funds.tsx';
import { Holders } from './pages/Holders.tsx';
import { Positions } from './pages/Positions.tsx';
import { Session } from './pages/Session.tsx';
import { Settings } from './pages/Settings.tsx';
import { Strategy } from './pages/Strategy.tsx';
import { connectStream, disconnectStream, loadState, useStore } from './store.ts';

type Page = 'session' | 'holders' | 'overview' | 'strategy' | 'account' | 'positions' | 'callout' | 'settings';

/** Ikony menu bocznego — jednolite SVG w kolorze tekstu. */
const navIcon = (children: ReactNode) => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

const NAV: [Page, ReactNode, string][] = [
  ['session', navIcon(<path d="M7 4.5v15l12-7.5z" fill="currentColor" />), 'Start'],
  [
    'holders',
    navIcon(
      <>
        {/* grupa osób — posiadacze tokena */}
        <circle cx="9" cy="8" r="3.5" />
        <path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6" />
        <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.4c2.1.7 3.5 2.8 3.5 5.6" />
      </>,
    ),
    'Holders',
  ],
  [
    'overview',
    navIcon(
      <>
        {/* wykres kołowy — podział środków */}
        <path d="M21 12a9 9 0 1 1-9-9v9z" />
        <path d="M15 3.5A9 9 0 0 1 20.5 9H15z" />
      </>,
    ),
    'Overview',
  ],
  [
    'account',
    navIcon(
      <>
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7" />
      </>,
    ),
    'Konta',
  ],
  ['positions', navIcon(<path d="M4 6h16M4 12h16M4 18h16" />), 'Pozycje'],
  [
    'strategy',
    navIcon(
      <>
        <circle cx="12" cy="12" r="9" />
        <circle cx="12" cy="12" r="5" />
        <circle cx="12" cy="12" r="1" fill="currentColor" />
      </>,
    ),
    'Strategia',
  ],
  [
    'callout',
    navIcon(
      <>
        {/* megafon (tuba do ogłoszeń) */}
        <path d="M3 11l18-5v12L3 14v-3z" />
        <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
      </>,
    ),
    'Callout',
  ],
  [
    'settings',
    navIcon(
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
      </>,
    ),
    'Ustawienia',
  ],
];

/** Dawne zakładki, które przeniosły się do Ustawień (stare linki nadal działają). */
const MOVED_TO_SETTINGS: Record<string, string> = { trading: 'strategy', market: 'market', stats: 'stats', system: 'monitoring' };
const PAGES = new Set<string>(NAV.map(([key]) => key));

function usePage(): [Page, (p: Page) => void] {
  // dawne zakładki Overview i Session Control to teraz jedna zakładka „Start”
  // Ustawienia mają podsekcje: #settings/strategy, #settings/risk…
  const read = (): Page => {
    const h = window.location.hash.slice(1).split('/')[0]!;
    if (MOVED_TO_SETTINGS[h]) {
      window.location.replace(`#settings/${MOVED_TO_SETTINGS[h]}`);
      return 'settings';
    }
    return PAGES.has(h) ? (h as Page) : 'session';
  };
  const [page, setPage] = useState<Page>(read);
  useEffect(() => {
    const on = () => setPage(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [page, (p) => (window.location.hash = p)];
}

/** Suma sald SOL wszystkich portfeli handlowych (włączonych i wyłączonych); null = brak portfeli. */
function useTotalBalance(): { sol: number; usd: number; count: number; partial: boolean } | null {
  const extra = useStore((s) => s.wallet.extra);
  const solUsd = useStore((s) => s.wallet.solUsd);
  const wallets = extra.filter((w) => w.kind === 'solana');
  if (!wallets.length) return null;
  const known = wallets.filter((w) => w.nativeBalance !== null);
  const sol = known.reduce((sum, w) => sum + (w.nativeBalance ?? 0), 0);
  return { sol, usd: sol * solUsd, count: wallets.length, partial: known.length < wallets.length };
}

/**
 * „Mój ekran” — tylko na serwerze z kilkoma ekranami (każda osoba ma swój, z własnym kursorem). Okna logowania kont
 * otwierają się na ekranie osoby, która kliknęła; podgląd ekranu n: noVNC na porcie 6079+n (przez tunel SSH ze skrótu).
 */
function ScreenPicker() {
  const [screens, setScreens] = useState<number[]>([]);
  const [mine, setMine] = useState<number | null>(myScreen);
  useEffect(() => {
    api
      .get<{ screens: number[] }>('/api/callout/screens')
      .then((r) => setScreens(r.screens))
      .catch(() => setScreens([]));
  }, []);
  if (screens.length < 2) return null;
  const choose = (n: number | null) => {
    if (n) localStorage.setItem(SCREEN_KEY, String(n));
    else localStorage.removeItem(SCREEN_KEY);
    setMine(n);
  };
  const viewer = mine ? `${window.location.protocol}//${window.location.hostname}:${6079 + mine}/vnc.html?autoconnect=true&resize=scale&reconnect=true` : null;
  return (
    <span className="row" style={{ gap: 8, flexWrap: 'nowrap' }} title="Okna logowania kont, które otworzysz, pojawią się na tym ekranie serwera">
      <span className={mine ? 'muted' : 'warn-text'}>{mine ? 'Mój ekran' : 'Wybierz swój ekran'}</span>
      <select value={mine ?? ''} onChange={(e) => choose(e.target.value ? Number(e.target.value) : null)} aria-label="Mój ekran serwera">
        {!mine && <option value="">—</option>}
        {screens.map((n) => (
          <option key={n} value={n}>
            Ekran {n}
          </option>
        ))}
      </select>
      {viewer && (
        <a className="btn btn-ghost btn-sm" href={viewer} target="_blank" rel="noreferrer">
          Otwórz ekran ↗
        </a>
      )}
    </span>
  );
}

/** Na żywo (co ~5 s z serwera): ile $ siedzi teraz w otwartych pozycjach i ile sesja zarobiła/straciła. */
function LiveStats({ stats }: { stats: SessionStats }) {
  const sym = stats.nativeSymbol ?? 'SOL';
  const est = stats.balanceKnown === false ? ' (szacunek — saldo któregoś portfela nieznane)' : '';
  const tone = (v: number) => (v > 0 ? 'pos' : v < 0 ? 'neg' : 'muted');
  return (
    <>
      <span
        className="topbar-balance"
        title={`Aktualna wartość ${stats.openPositions} otwartych pozycji (${fmtSol(stats.positionsValue.sol, false, sym)}). Niezrealizowany wynik: ${fmtUsd(stats.unrealizedPnl.usd, true)}.`}
      >
        <span className="muted">W obiegu</span> <b className="mono">{fmtUsd(stats.positionsValue.usd)}</b>
        <span className="muted"> · {stats.openPositions} poz.</span>
      </span>
      <span
        className="topbar-balance"
        title={`Wynik sesji od startu${est}: zrealizowany ${fmtUsd(stats.realizedPnl.usd, true)}, niezrealizowany ${fmtUsd(stats.unrealizedPnl.usd, true)}, koszty ${fmtUsd(stats.totalCosts.usd)}. Kapitał: ${fmtUsd(stats.startCapital.usd)} → ${fmtUsd(stats.currentCapital.usd)}.`}
      >
        <span className="muted">Wynik sesji</span>{' '}
        <b className={`mono ${tone(stats.totalPnl.usd)}`}>{fmtUsd(stats.totalPnl.usd, true)}</b>
        <span className={`mono ${tone(stats.pnlPct)}`}> ({fmtPct(stats.pnlPct)})</span>
        {est && <span className="warn-text"> *</span>}
      </span>
    </>
  );
}

function TopBar() {
  const session = useStore((s) => s.session);
  const connected = useStore((s) => s.connected);
  const total = useTotalBalance();
  const stats = useStore((s) => s.stats);
  return (
    <header className="topbar">
      <ScreenPicker />
      {total && (
        <span
          className="topbar-balance"
          title={`Suma sald wszystkich portfeli handlowych (${total.count})${total.partial ? ' — części sald nie udało się jeszcze odczytać' : ''}`}
        >
          <span className="muted">Saldo</span> <b className="mono">{fmtSol(total.sol)}</b>
          {total.usd > 0 && <span className="muted mono"> · {fmtUsd(total.usd)}</span>}
          {total.partial && <span className="warn-text"> *</span>}
        </span>
      )}
      {stats && <LiveStats stats={stats} />}
      <span className="grow" />
      {/* LIVE = otwarta sesja na prawdziwych środkach, PAPER = symulacja, OFFLINE = brak sesji; utrata połączenia ma pierwszeństwo */}
      {!connected ? (
        <span className="badge b-red" title="Brak połączenia z serwerem — ponawianie">
          <span className="dot pulse" />
          BRAK POŁĄCZENIA
        </span>
      ) : session?.mode === 'live' ? (
        <span className="badge b-green" title="Sesja live — bot handluje prawdziwymi środkami">
          <span className="dot pulse" />
          LIVE
        </span>
      ) : session ? (
        <span className="badge b-blue" title="Sesja paper — symulacja, bez prawdziwych transakcji">
          <span className="dot pulse" />
          PAPER
        </span>
      ) : (
        <span className="badge b-gray" title="Brak otwartej sesji">
          <span className="dot" />
          OFFLINE
        </span>
      )}
    </header>
  );
}

function Shell() {
  const [page, setPage] = usePage();
  const errors = useStore((s) => s.health?.unacknowledgedErrors ?? 0);
  const loaded = useStore((s) => s.loaded);
  const updateAvailable = useStore((s) => s.updateAvailable);
  const version = useStore((s) => s.meta.version);
  const pages: Record<Page, ReactNode> = {
    session: <Session />,
    holders: <Holders />,
    overview: <Funds />,
    strategy: <Strategy />,
    account: <Account />,
    positions: <Positions />,
    callout: <Callout />,
    settings: <Settings />,
  };
  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand">
          <div className="brand-logo">◎</div>SolDesk
        </div>
        {NAV.map(([key, ico, label]) => (
          <button key={key} className={`nav-item ${page === key ? 'active' : ''}`} onClick={() => setPage(key)}>
            <span className="ico">{ico}</span>
            <span className="label">{label}</span>
            {key === 'settings' && errors > 0 && <span className="nav-badge" title="Nowe błędy — Ustawienia → Monitoring">{errors}</span>}
          </button>
        ))}
        <div className="sidebar-foot nav-bottom">v{version}</div>
      </nav>
      <div className="main">
        <TopBar />
        {updateAvailable && (
          <div className="info-box spread" style={{ margin: '12px 18px 0' }}>
            <span>Dostępna nowa wersja panelu — odśwież stronę, aby z niej korzystać.</span>
            <button className="btn btn-primary btn-sm" onClick={() => window.location.reload()}>
              Odśwież
            </button>
          </div>
        )}
        <main className="content">{loaded ? pages[page] : <div className="empty">Ładowanie…</div>}</main>
      </div>
    </div>
  );
}

export function App() {
  const [error, setError] = useState<string | null>(null);

  // bez logowania: panel od razu pobiera stan i łączy się z serwerem na żywo
  useEffect(() => {
    void loadState().catch((e) => setError((e as Error).message));
    connectStream();
    return () => disconnectStream();
  }, []);

  if (error) {
    return (
      <div className="login">
        <div className="login-card">
          <b>Nie można połączyć się z panelem</b>
          <div className="muted small">{error}</div>
          <button className="btn btn-primary" onClick={() => window.location.reload()}>
            Spróbuj ponownie
          </button>
        </div>
      </div>
    );
  }
  return (
    <>
      <Shell />
      <Toasts />
    </>
  );
}
