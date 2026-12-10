import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { type AccountInfo, type DataSource, type ExecutionMode, type MarketSnapshot, type TokenInfo, type TokenPreview, type TokenSearchResult, type SessionWalletTier, type WalletTier } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { TimeframeChart } from '../components/charts.tsx';
import { ConfirmModal, Panel } from '../components/ui.tsx';
import { ExtLink } from '../components/ExtLink.tsx';
import { FlowPanel } from '../components/FlowPanel.tsx';
import { Playzone } from '../components/Playzone.tsx';
import { BotPowerPanel } from '../components/BotPowerPanel.tsx';
import { chainName, tokenLinks } from '../chains.ts';
import { fmtCompact, fmtPct, fmtPrice, fmtTime, pnlClass, shortAddr } from '../format.ts';
import { toast, useStore } from '../store.ts';
import { Dashboard } from './Overview.tsx';
import { StatsHero } from './Statistics.tsx';
import { SourceIcon, sourceInfo } from './Account.tsx';

const PREVIEW_REFRESH_MS = 15_000;
/** Poniżej tej szerokości karty idą jedna pod drugą i strona się przewija (bez dopasowania do wysokości okna). */
const STACK_BELOW = 1180;
const STACKED_CHART_HEIGHT = 360;

/**
 * Pulpit sesji sięga do dołu okna (bez pustego miejsca pod spodem): wysokość = wolne miejsce od góry pulpitu do dołu.
 * Szerokość ustala CSS (max 2800 px, wyśrodkowany — na szerokim monitorze przerwy po bokach).
 */
function useFitScreen() {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    if (!el?.parentElement) return;
    const parent = el.parentElement;
    const measure = () => {
      const cs = getComputedStyle(parent);
      const avail = parent.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const top = el.getBoundingClientRect().top + window.scrollY;
      setHeight(avail < STACK_BELOW ? null : Math.max(560, Math.floor(window.innerHeight - top - 16)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [el]);
  return { ref: setEl, style: { height: height ?? undefined } as React.CSSProperties, fitted: height !== null, height };
}

/** Wykres w trakcie sesji: ~45% wysokości pulpitu (260–680 px), ale tak, żeby kartom pod nim zostało ~320 px. */
const LIVE_ABOVE_AND_BELOW = 640; // pasek tokena + liczby sesji + nagłówek wykresu + odstępy + min. wysokość kart pod wykresem
function liveChartHeight(pageHeight: number | null): number {
  if (pageHeight === null) return STACKED_CHART_HEIGHT;
  return Math.round(Math.max(260, Math.min(680, pageHeight * 0.45, pageHeight - LIVE_ABOVE_AND_BELOW)) / 10) * 10;
}

/**
 * Wysokość wykresu = wolne miejsce w jego kolumnie (minus nagłówek i przyciski interwału), gdy pulpit wypełnia okno;
 * zaokrąglona do 10 px, bo zmiana wysokości tworzy wykres od nowa.
 */
function useChartFill(fitted: boolean) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(STACKED_CHART_HEIGHT);
  useEffect(() => {
    if (!el || !fitted) return setHeight(STACKED_CHART_HEIGHT);
    const measure = () => {
      const box = el.querySelector<HTMLElement>('.chart-box, .empty');
      if (!box || !el.clientHeight) return;
      // odstęp wykresu od góry kolumny (nagłówek panelu, przyciski interwału)
      const above = box.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const next = Math.max(240, Math.floor((el.clientHeight - above - 4) / 10) * 10);
      setHeight((prev) => (Math.abs(prev - next) >= 10 ? next : prev));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // wykres pojawia się w kolumnie później (świece się wczytują) — wtedy też pomiar
    const mo = new MutationObserver(measure);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [el, fitted]);
  return { ref: setEl, height };
}

/** CA Solany (base58), adres EVM (0x…) albo link, w którym taki adres występuje. */
function looksLikeAddress(q: string): boolean {
  return /0x[0-9a-fA-F]{40}/.test(q) || /[1-9A-HJ-NP-Za-km-z]{32,44}/.test(q);
}

/** Token z pump.fun (krzywa bondingowa / PumpSwap albo typowy adres kończący się na „pump”). */
function isPumpFun(r: TokenSearchResult): boolean {
  return r.chain === 'solana' && (r.dexId.startsWith('pump') || r.address.endsWith('pump'));
}

/** Logo tokena; gdy brak albo się nie wczyta — pierwsza litera symbolu. */
function TokenAvatar({ url, symbol }: { url?: string; symbol: string }) {
  const [failed, setFailed] = useState(false);
  if (!url || failed) return <span className="search-result-avatar">{symbol.slice(0, 1).toUpperCase() || '?'}</span>;
  return <img src={url} alt="" onError={() => setFailed(true)} />;
}

/** Wiek pary: „5 min”, „3 h”, „12 d”. */
function fmtAge(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86_400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} d`;
}

/** Jedna liczba w pasku tokena: etykieta nad wartością. */
function StripKv({ label, children, className = '' }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`ts-kv ${className}`}>
      <span>{label}</span>
      <div className="ts-val">{children}</div>
    </div>
  );
}

/**
 * Pasek tokena (jedna linia): nazwa, CA, cena, market cap, płynność, wolumen, kupna/sprzedaże z 5 min, linki i akcje.
 * Gdy jest bieżący snapshot rynku, liczby są na żywo; w przeciwnym razie z chwili wyszukania tokena.
 */
export function TokenHeader({ token, snapshot, actions }: { token: TokenInfo; snapshot?: MarketSnapshot | null; actions?: React.ReactNode }) {
  const price = snapshot?.priceUsd ?? token.priceUsd;
  const liquidity = snapshot?.liquidityUsd ?? token.liquidityUsd;
  const volume = snapshot?.volume24hUsd ?? token.volume24hUsd;
  return (
    <div className="ts">
      <div className="ts-id">
        <span className="ts-avatar">
          <TokenAvatar url={token.imageUrl} symbol={token.symbol} />
        </span>
        <div className="ts-id-text">
          <div className="ts-name" title={`${token.name} · para ${token.dexId} / ${token.quoteSymbol}`}>
            <b>{token.symbol}</b>
            {token.name.toLowerCase() !== token.symbol.toLowerCase() && <span className="faint">{token.name}</span>}
            <span className="badge b-cyan">{chainName(token.chain)}</span>
          </div>
          <button className="ts-ca" title={`${token.address} — kliknij, żeby skopiować`} onClick={() => void navigator.clipboard.writeText(token.address).then(() => toast('Skopiowano CA', 'ok'))}>
            {token.address.slice(0, 5)}…{token.address.slice(-5)}
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="11" height="11" rx="2" />
              <path d="M5 15V6a2 2 0 0 1 2-2h9" />
            </svg>
          </button>
        </div>
      </div>
      <StripKv label="Cena" className="ts-price">
        <b>${fmtPrice(price)}</b>
        {snapshot && (
          <em className={pnlClass(snapshot.priceChange5mPct)} title="Zmiana w ostatnich 5 minutach">
            5m {fmtPct(snapshot.priceChange5mPct)}
          </em>
        )}
      </StripKv>
      <StripKv label="Market cap">
        <b>${fmtCompact(token.marketCapUsd)}</b>
      </StripKv>
      <StripKv label="Płynność">
        <b>${fmtCompact(liquidity)}</b>
      </StripKv>
      <StripKv label="Wolumen 24 h">
        <b>${fmtCompact(volume)}</b>
      </StripKv>
      <StripKv label="Kupna / sprzedaże 5 min">
        {snapshot ? (
          <b>
            <span className="pos">{snapshot.buys5m}</span>
            <span className="faint"> / </span>
            <span className="neg">{snapshot.sells5m}</span>
          </b>
        ) : (
          <b className="faint">—</b>
        )}
      </StripKv>
      <div className="ts-links">
        {tokenLinks(token.chain, token.address).map(([label, url]) => (
          <ExtLink key={label} href={url} className="th-link">
            {label} ↗
          </ExtLink>
        ))}
      </div>
      {actions && <div className="ts-actions">{actions}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 1. Brak sesji: CA → podgląd → zachowanie bota → start
// ---------------------------------------------------------------------------

function Setup() {
  const fit = useFitScreen();
  const chart = useChartFill(fit.fitted);
  const meta = useStore((s) => s.meta);
  const trading = useStore((s) => s.settings.trading);
  /** to, co wpisuje użytkownik: nazwa, symbol, CA albo link */
  const [query, setQuery] = useState('');
  /** wybrany adres tokena (z wklejonego CA albo kliknięty wynik wyszukiwania) */
  const [address, setAddress] = useState('');
  const [results, setResults] = useState<TokenSearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  /** aplikacja produkcyjna: zawsze prawdziwe dane rynkowe */
  const source: DataSource = 'live';
  const [mode, setMode] = useState<ExecutionMode>('paper');
  /** portfele sesji: zwykłe albo premium (z nich handel i callouty) */
  const [walletTier, setWalletTier] = useState<SessionWalletTier>('standard');
  /** tylko konta jednej platformy (pump.fun / GMGN / FOMO) albo wszystkie */
  const [walletPlatform, setWalletPlatform] = useState<'all' | 'pumpfun' | 'gmgn' | 'fomo'>('all');
  // portfele (do liczników zwykłe/premium przy wyborze) — raz przy wejściu na ekran startu
  const [account, setAccount] = useState<AccountInfo | null>(null);
  useEffect(() => {
    api.get<AccountInfo>('/api/account').then(setAccount).catch(() => undefined);
  }, []);
  const [capital, setCapital] = useState(trading.paperStartingCapitalUsd);
  const [phrase, setPhrase] = useState('');
  const [preview, setPreview] = useState<TokenPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  // wpisany tekst: CA/link → od razu podgląd; nazwa/symbol → lista wyników z DexScreener
  useEffect(() => {
    const q = query.trim();
    if (looksLikeAddress(q)) {
      setResults(null);
      setAddress(q);
      return;
    }
    setAddress('');
    if (q.length < 2) {
      setResults(null);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const t = setTimeout(() => {
      api
        .get<TokenSearchResult[]>(`/api/token/search?q=${encodeURIComponent(q)}`)
        .then((r) => !cancelled && setResults(r))
        .catch((e) => !cancelled && (setResults([]), setError((e as Error).message)))
        .finally(() => !cancelled && setSearching(false));
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(t);
      setSearching(false);
    };
  }, [query]);

  // podgląd wybranego tokena (z opóźnieniem) + odświeżanie co 15 s
  useEffect(() => {
    const a = address.trim();
    setPreview(null);
    setError(null);
    if (a.length < 32) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = (first: boolean) => {
      if (first) setLoading(true);
      api
        .get<TokenPreview>(`/api/token/preview?address=${encodeURIComponent(a)}&source=${source}`)
        .then((p) => {
          if (cancelled) return;
          setPreview(p);
          setUpdatedAt(Date.now());
          setError(null);
        })
        .catch((e) => !cancelled && first && setError((e as Error).message))
        .finally(() => {
          if (cancelled) return;
          setLoading(false);
          timer = setTimeout(() => load(false), PREVIEW_REFRESH_MS);
        });
    };
    timer = setTimeout(() => load(true), 450);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [address]);

  const token = preview?.token ?? null;
  const snapshot = preview?.snapshot ?? null;
  // włączone portfele każdego poziomu w sieci tokena; portfel główny (jeśli jest) liczy się do zwykłych
  const tierCounts: Record<WalletTier, number> = (() => {
    const kind = token && token.chain !== 'solana' ? 'evm' : 'solana';
    const list = (account?.tradingWallets ?? []).filter((w) => w.enabled && w.kind === kind);
    const main = kind === 'solana' ? account?.walletAddress : account?.evmWalletAddress;
    return {
      standard: list.filter((w) => (w.tier ?? 'standard') === 'standard').length + (main ? 1 : 0),
      premium: list.filter((w) => w.tier === 'premium').length,
    };
  })();

  // włączone portfele wybranego poziomu w sieci tokena, wg platformy konta (Konta → ✎ → Platforma)
  const platformCounts: Record<'all' | 'pumpfun' | 'gmgn' | 'fomo', number> | null = (() => {
    if (!account) return null;
    const kind = token && token.chain !== 'solana' ? 'evm' : 'solana';
    const src = account.walletSources ?? {};
    const list = (account.tradingWallets ?? []).filter((w) => w.enabled && w.kind === kind && (walletTier === 'all' || (w.tier ?? 'standard') === walletTier));
    const n = (p: string) => list.filter((w) => src[w.address.toLowerCase()] === p).length;
    return { all: list.length, pumpfun: n('pumpfun'), gmgn: n('gmgn'), fomo: n('fomo') };
  })();

  /** Powrót do wyboru tokena. */
  const exit = () => {
    setQuery('');
    setAddress('');
    setResults(null);
    setPhrase('');
    window.scrollTo(0, 0);
  };

  const start = async () => {
    await api.post('/api/session/start', {
      tokenAddress: address.trim(),
      mode,
      dataSource: source,
      startingCapitalUsd: mode === 'paper' ? capital : undefined,
      confirmPhrase: mode === 'live' ? phrase : undefined,
      walletTier,
      walletPlatform,
    });
  };

  return (
    <>
      {token ? null : (
        /* wybór tokena — znika, gdy token jest wybrany; pusty stoi na środku ekranu, po wpisaniu/wklejeniu płynnie jedzie do góry */
        <div className={`search-stage${query.trim() ? ' active' : ''}`}>
        <section className="search-hero">
          <div className="search-hero-head">
            <h1 className="search-hero-title">Znajdź token</h1>
            <div className="search-hero-sub">Wpisz nazwę lub symbol — albo wklej adres kontraktu (CA) czy link z pump.fun, GMGN lub DexScreener.</div>
          </div>

          <div className={`search-box ${searching || loading ? 'busy' : ''}`}>
            <svg className="search-box-ico" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3.5-3.5" />
            </svg>
            <input
              autoFocus
              placeholder="np. pepe, $WIF, CA tokena albo link z pump.fun"
              value={query}
              onChange={(e) => {
                setError(null);
                setQuery(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && results?.[0]) setAddress(results[0].address);
                if (e.key === 'Escape') setQuery('');
              }}
            />
            {query && (
              <button className="search-box-clear" onClick={() => setQuery('')} aria-label="Wyczyść" title="Wyczyść">
                ✕
              </button>
            )}
          </div>

          {error && <div className="err-box">{error}</div>}
          {loading && <div className="search-status">Pobieram dane tokena…</div>}

          {!address && results && (
            <div className="search-results">
              {searching && !results.length ? null : results.length ? (
                results.map((r) => (
                  <button key={`${r.chain}:${r.address}`} className="search-result" onClick={() => setAddress(r.address)}>
                    <TokenAvatar url={r.imageUrl} symbol={r.symbol} />
                    <span className="search-result-main">
                      <span className="search-result-name">
                        <b>{r.name}</b> <span className="muted">${r.symbol}</span>
                      </span>
                      <span className="search-result-tags">
                        <span className="badge b-cyan">{chainName(r.chain)}</span>
                        {isPumpFun(r) && <span className="badge b-green">pump.fun</span>}
                        <span className="mono faint small">{shortAddr(r.address, 5)}</span>
                        {r.createdAt && <span className="faint small">· {fmtAge(r.createdAt)}</span>}
                      </span>
                    </span>
                    <span className="search-result-stats">
                      <span>
                        <span className="faint">MC</span> <b>{fmtCompact(r.marketCapUsd)}</b>
                      </span>
                      <span>
                        <span className="faint">Płynność</span> <b>{fmtCompact(r.liquidityUsd)}</b>
                      </span>
                      <span>
                        <span className="faint">Wol. 24 h</span> <b>{fmtCompact(r.volume24hUsd)}</b>
                      </span>
                    </span>
                    <span className="search-result-go">›</span>
                  </button>
                ))
              ) : (
                <div className="search-status">Nic nie znaleziono dla „{query.trim()}”. Spróbuj innej nazwy albo wklej CA.</div>
              )}
            </div>
          )}
          {searching && !results?.length && <div className="search-status">Szukam…</div>}
        </section>
        </div>
      )}

      {token && preview && (
        <>
          <div className="sd sd-setup" ref={fit.ref} style={fit.style}>
          <Panel flush>
            <TokenHeader
              token={token}
              snapshot={snapshot}
              actions={
                <>
                  {updatedAt && <span className="faint">odświeżane co 15 s · {fmtTime(updatedAt)}</span>}
                  <button className="btn btn-sm" onClick={exit} title="Wraca do wyboru tokena. Zapisane ustawienia bota zostają.">
                    ← Wyjdź
                  </button>
                </>
              }
            />
          </Panel>
          <div className="sd-top">
          <Playzone
            launch={{
              tokenSymbol: token.symbol,
              isSolana: token.chain === 'solana',
              chainLabel: chainName(token.chain),
              nativeSymbol: token.nativeSymbol,
              mode,
              setMode,
              capital,
              setCapital,
              walletTier,
              setWalletTier,
              walletPlatform,
              setWalletPlatform,
              platformCounts,
              // przed wczytaniem listy nie blokujemy wyboru (serwer i tak sprawdza przy starcie)
              tierCounts: account ? tierCounts : null,
              phrase,
              setPhrase,
              liveEnabled: meta.liveTradingEnabled,
              confirmPhrase: meta.liveConfirmPhrase,
              snapshot,
              onStart: start,
            }}
          />
          <BotPowerPanel chain={token.chain} walletTier={walletTier} />
          </div>
          <div className="sd-chart" ref={chart.ref}>
            <Panel title="Wykres ceny i wolumenu" flush>
              <TimeframeChart address={token.address} baseCandles={preview.candles} baseTf={preview.timeframeSec} height={chart.height} empty="Brak świec dla tego tokena w tym interwale" />
            </Panel>
          </div>
          </div>

        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// 2. Aktywna sesja: wykres na żywo (reszta widoku w przebudowie)
// ---------------------------------------------------------------------------

/** Tymczasowe zakończenie sesji (na czas przebudowy widoku sesji): sprzedaje otwarte pozycje i kończy sesję. */
function StopSessionButton() {
  const session = useStore((s) => s.session)!;
  const positions = useStore((s) => s.positions.length);
  const [confirm, setConfirm] = useState(false);
  const stopping = session.status === 'stopping';
  return (
    <>
      <button className="btn btn-red btn-sm" disabled={stopping} onClick={() => setConfirm(true)}>
        {stopping ? 'Kończę sesję…' : '■ Zakończ sesję'}
      </button>
      {confirm &&
        createPortal(
        <ConfirmModal
          title="Zakończyć sesję?"
          danger
          confirmLabel="Zakończ sesję"
          onConfirm={async () => {
            await api.post('/api/session/stop', { liquidate: true });
            toast('Sesja kończy się', 'ok');
          }}
          onClose={() => setConfirm(false)}
        >
          {positions > 0
            ? `Bot przestanie handlować, a ${positions === 1 ? 'otwarta pozycja zostanie sprzedana' : `${positions} otwarte pozycje zostaną sprzedane`} po bieżącej cenie.`
            : 'Bot przestanie handlować. Nie ma otwartych pozycji do sprzedania.'}
          {session.mode === 'paper' ? ' Tryb paper — bez prawdziwych środków.' : ' Tryb LIVE — sprzedaż odbędzie się prawdziwymi transakcjami.'}
        </ConfirmModal>,
          document.body,
        )}
    </>
  );
}

function Live() {
  const token = useStore((s) => s.token);
  const snapshot = useStore((s) => s.market.snapshot);
  const fit = useFitScreen();
  return (
    <div className="sd sd-live" ref={fit.ref} style={fit.style}>
      {token && (
        <Panel flush>
          <TokenHeader token={token} snapshot={snapshot} />
        </Panel>
      )}
      <div className="sd-top">
        <LiveSessionStats />
        <Playzone />
      </div>
      <Dashboard height={liveChartHeight(fit.height)} />
      <div className="sd-bottom">
        <div className="sd-flow">
          <FlowPanel />
        </div>
        <SessionBots />
        <BotPowerPanel />
      </div>
    </div>
  );
}

/** Najważniejsze liczby sesji na żywo (odświeżane co ~5 s): wydane, transakcje, wolumen, PNL; tu też zakończenie sesji. */
function LiveSessionStats() {
  const stats = useStore((s) => s.stats);
  const session = useStore((s) => s.session)!;
  const tier = session.walletTier === 'premium' ? 'premium' : session.walletTier === 'all' ? 'zwykłe + premium' : 'zwykłe';
  return (
    <Panel
      className="sd-kpi"
      title={
        <span title="Sesja handluje tylko tymi portfelami — z nich też losowane są konta do calloutów">
          Sesja #{session.id} <span className="faint">· {session.tokenSymbol} · portfele {tier} · {session.mode === 'paper' ? 'paper' : 'live'}</span>
        </span>
      }
      actions={<StopSessionButton />}
      flush
    >
      {stats ? <StatsHero stats={stats} /> : <div className="empty">Statystyki pojawią się po pierwszym odczycie</div>}
    </Panel>
  );
}

/** Kolejność platform na liście botów; pozostałe (stare oznaczenia) po nich, na końcu portfele bez platformy. */
const BOT_PLATFORM_ORDER = ['pumpfun', 'gmgn', 'fomo'];

/**
 * Boty (portfele handlowe) tej sesji według platform: ile ich jest i ile ma teraz otwartą pozycję. Te same portfele co
 * na serwerze: włączone, z sieci sesji i jej poziomu (zwykłe / premium / oba).
 */
function SessionBots() {
  const session = useStore((s) => s.session)!;
  const positions = useStore((s) => s.positions);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  useEffect(() => {
    const load = () => void api.get<AccountInfo>('/api/account').then(setAccount).catch(() => undefined);
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);
  const kind = session.chain === 'solana' ? 'solana' : 'evm';
  const tier = session.walletTier ?? 'standard';
  const sources = account?.walletSources ?? {};
  const wallets = (account?.tradingWallets ?? []).filter((w) => w.enabled && w.kind === kind && (tier === 'all' || (w.tier ?? 'standard') === tier));
  const inPosition = new Set(positions.filter((p) => p.status === 'open').map((p) => p.walletId));
  const groups = new Map<string, { total: number; open: number }>();
  for (const w of wallets) {
    const id = sources[w.address.toLowerCase()] ?? 'none';
    const g = groups.get(id) ?? { total: 0, open: 0 };
    g.total++;
    if (inPosition.has(w.id)) g.open++;
    groups.set(id, g);
  }
  const rank = (id: string) => (id === 'none' ? 99 : BOT_PLATFORM_ORDER.includes(id) ? BOT_PLATFORM_ORDER.indexOf(id) : 50);
  const rows = [...groups.entries()].sort((x, y) => rank(x[0]) - rank(y[0]));
  const openTotal = rows.reduce((a, [, g]) => a + g.open, 0);
  return (
    <Panel
      title="Boty w sesji"
      actions={
        <span className="small muted">
          <b className="mono">{wallets.length}</b> · w pozycji <b className="mono pos">{openTotal}</b>
        </span>
      }
    >
      {!account ? (
        <div className="muted small">Wczytuję portfele…</div>
      ) : rows.length === 0 ? (
        <div className="muted small">Brak włączonych portfeli tej sesji.</div>
      ) : (
        <div className="sb-list">
          {rows.map(([id, g]) => (
            <div key={id} className="sb-row">
              {id === 'none' ? <span className="sb-none">—</span> : <SourceIcon id={id} size={22} />}
              <span className="sb-name">{id === 'none' ? 'Bez platformy' : (sourceInfo(id)?.label ?? id)}</span>
              <span className="sb-bar" aria-hidden="true">
                <span style={{ width: `${(g.total / wallets.length) * 100}%` }} />
              </span>
              <b className="mono sb-count">{g.total}</b>
              <span className={`small mono sb-open${g.open ? ' pos' : ' faint'}`} title="Portfele z otwartą pozycją teraz">
                {g.open} w poz.
              </span>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

/** Zakładka „Sesja”: bez sesji — wyszukanie tokena i podgląd; z sesją — panel na żywo i sterowanie botem. */
export function Session() {
  const session = useStore((s) => s.session);
  return session ? <Live /> : <Setup />;
}
