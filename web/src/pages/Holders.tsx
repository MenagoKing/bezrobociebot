import { useEffect, useState } from 'react';
import type { AccountInfo, TradingWallet, WalletKind } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { ActionButton, Badge, ConfirmModal, InfoTip, PageHeader, PageIcons, Panel, useNow } from '../components/ui.tsx';
import { ExtLink } from '../components/ExtLink.tsx';
import { addressUrl, txUrl } from '../chains.ts';
import { fmtSol, fmtUsd, shortAddr } from '../format.ts';
import { toast, useStore } from '../store.ts';
import { syncWalletMeta } from './Account.tsx';

// Zakładka „Holders”: wygenerowane hurtowo konta pump.fun (pary BNB + Solana) jako przyszli posiadacze tokena sesji.
// Panel planuje rozkład: ilu holderów (1–200) i jaka suma na zakupy — z presetami liczonymi z tokena sesji.

const MAX_HOLDERS = 200;
const COUNT_KEY = 'soldesk.holders.count';
const SUM_KEY = 'soldesk.holders.sum';

/** Opłata sieci za jeden swap (w walucie natywnej) — z zapasem na priority fee / gas. */
const SWAP_FEE_NATIVE: Record<WalletKind, number> = { solana: 0.0001, evm: 0.0003 };
/** Najmniejszy zakup, który ma sens niezależnie od opłat (USD). */
const MIN_FLOOR_USD = 1;
/** Opłaty kupna + sprzedaży mają zjadać najwyżej tyle procent zakupu. */
const MAX_FEE_SHARE = 0.02;
/** Optymalnie: pojedynczy zakup rusza cenę najwyżej o ~1% (≈ 0,5% płynności puli). */
const OPTIMAL_LIQUIDITY_SHARE = 0.005;

/** Przebieg zakupów holderów z serwera (GET /api/holders/status). */
type ItemStatus = 'pending' | 'buying' | 'opened' | 'skipped' | 'failed' | 'uncertain' | 'stopped';
interface RunItem {
  walletId: number;
  label: string;
  status: ItemStatus;
  amount: number | null;
  txSignature: string | null;
  error: string | null;
  close: CloseStatus | null;
  sellTx: string | null;
  proceedsNative: number | null;
}
type CloseStatus = 'open' | 'selling' | 'closed' | 'empty' | 'sell_failed';
type Phase = 'buying' | 'holding' | 'closing' | 'done';
interface HoldersRun {
  id: number;
  running: boolean;
  phase: Phase;
  stopRequested: boolean;
  startedAt: number;
  /** termin automatycznego zamknięcia pozycji */
  closeAt: number;
  finishedAt: number | null;
  mode: 'paper' | 'live';
  token: { address: string; chain: string; symbol: string; nativeSymbol: string };
  count: number;
  sumUsd: number;
  perWalletUsd: number;
  perWalletNative: number;
  opened: number;
  failed: number;
  skipped: number;
  closed: number;
  closeFailed: number;
  proceedsNative: number;
  items: RunItem[];
}

const CLOSE_BADGE: Record<CloseStatus, [string, 'green' | 'red' | 'amber' | 'blue' | 'gray' | 'cyan']> = {
  open: ['pozycja otwarta', 'green'],
  selling: ['sprzedaje…', 'cyan'],
  closed: ['zamknięta', 'blue'],
  empty: ['zamknięta (brak tokenów)', 'gray'],
  sell_failed: ['sprzedaż nieudana', 'red'],
};
const PHASE_LABEL: Record<Phase, string> = { buying: 'Kupuje', holding: 'Trzyma', closing: 'Zamyka pozycje', done: 'Zakończono' };
const fmtLeft = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const ITEM_BADGE: Record<ItemStatus, [string, 'green' | 'red' | 'amber' | 'blue' | 'gray' | 'cyan']> = {
  pending: ['w kolejce', 'gray'],
  buying: ['kupuje…', 'cyan'],
  opened: ['pozycja otwarta', 'green'],
  skipped: ['pominięty', 'amber'],
  failed: ['błąd', 'red'],
  uncertain: ['niepewne', 'amber'],
  stopped: ['zatrzymany', 'gray'],
};

/** Odczyt przebiegu: co 2 s w trakcie zakupów, co 10 s bez nich. */
function useHoldersRun(): [HoldersRun | null, (r: HoldersRun | null) => void] {
  const [run, setRun] = useState<HoldersRun | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      let running = false;
      try {
        const r = await api.get<{ run: HoldersRun | null }>('/api/holders/status');
        if (!alive) return;
        setRun(r.run);
        running = !!r.run?.running;
      } catch {
        // chwilowy brak połączenia — następna próba za chwilę
      }
      if (alive) timer = setTimeout(() => void tick(), running ? 2000 : 10000);
    };
    void tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [run?.id, run?.running]);
  return [run, setRun];
}

interface Pair {
  label: string;
  solana: TradingWallet | null;
  evm: TradingWallet | null;
}

/** Konta z grupy „generated” połączone w pary po nazwie (tak jak w Kontach → Pump.fun → Wygenerowane). */
function pairsOf(account: AccountInfo | null): Pair[] {
  if (!account) return [];
  const groups = account.walletGroups ?? {};
  const map = new Map<string, Pair>();
  for (const w of account.tradingWallets ?? []) {
    if (groups[w.address.toLowerCase()] !== 'generated') continue;
    const p = map.get(w.label) ?? { label: w.label, solana: null, evm: null };
    if (w.kind === 'solana') p.solana ??= w;
    else p.evm ??= w;
    map.set(w.label, p);
  }
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label, 'pl', { numeric: true }));
}

const ceilTo = (v: number, step: number) => Math.ceil(v / step - 1e-9) * step;
const niceUsd = (v: number) => (v < 10 ? ceilTo(v, 0.1) : v < 100 ? ceilTo(v, 0.5) : ceilTo(v, 1));
const fmtInput = (v: number) => String(Math.round(v * 100) / 100);

function loadCount(): number {
  const n = Number(localStorage.getItem(COUNT_KEY));
  return Number.isInteger(n) && n >= 1 && n <= MAX_HOLDERS ? n : 20;
}

export function Holders() {
  const token = useStore((s) => s.token);
  const snapshot = useStore((s) => s.market.snapshot);
  const wallet = useStore((s) => s.wallet);
  const trading = useStore((s) => s.settings.trading);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [count, setCountState] = useState(loadCount);
  const [sumInput, setSumInputState] = useState(() => localStorage.getItem(SUM_KEY) ?? '');
  const [preset, setPreset] = useState<'min' | 'optimal' | null>(null);
  const session = useStore((s) => s.session);
  const [run, setRun] = useHoldersRun();
  const [confirming, setConfirming] = useState(false);

  const reload = async () => {
    try {
      setAccount(await syncWalletMeta(await api.get<AccountInfo>('/api/account')));
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  };
  useEffect(() => {
    void reload();
  }, []);

  const setCount = (n: number) => {
    setCountState(n);
    localStorage.setItem(COUNT_KEY, String(n));
  };
  const setSum = (v: string, from: 'min' | 'optimal' | null = null) => {
    setSumInputState(v);
    setPreset(from);
    localStorage.setItem(SUM_KEY, v);
  };

  // sieć tokena sesji decyduje, które portfele z pary kupują (Solana albo BNB)
  const kind: WalletKind = !token || token.chain === 'solana' ? 'solana' : 'evm';
  const nativeSymbol = token?.nativeSymbol ?? (kind === 'solana' ? 'SOL' : 'BNB');
  const nativeUsd = snapshot?.solUsd || (kind === 'solana' ? wallet.solUsd : wallet.evm?.nativeUsd) || 0;
  const liquidityUsd = snapshot?.liquidityUsd || token?.liquidityUsd || 0;
  const priceUsd = snapshot?.priceUsd || token?.priceUsd || 0;

  const pairs = pairsOf(account);
  const holders = pairs.filter((p) => (kind === 'solana' ? p.solana : p.evm));
  const available = holders.length;
  const missing = Math.max(0, count - available);

  // najniższa sensowna kwota zakupu na jeden portfel: opłaty kupna i sprzedaży ≤ 2% zakupu, min. $1 i co najmniej 1 token
  const feeUsd = SWAP_FEE_NATIVE[kind] * nativeUsd;
  const minPerWallet = token && nativeUsd > 0 ? niceUsd(Math.max(MIN_FLOOR_USD, (2 * feeUsd) / MAX_FEE_SHARE, priceUsd)) : null;
  // optymalnie: ~3× minimum (albo min. kwota zakupu z Ustawień), ale pojedynczy zakup ≤ ~1% ruchu ceny
  const impactCap = liquidityUsd > 0 ? liquidityUsd * OPTIMAL_LIQUIDITY_SHARE : Infinity;
  const optimalPerWallet = minPerWallet === null ? null : niceUsd(Math.max(minPerWallet, Math.min(Math.max(minPerWallet * 3, trading.minTradeUsd), impactCap)));
  const thinLiquidity = minPerWallet !== null && impactCap < minPerWallet;

  const sum = Number(sumInput.replace(',', '.'));
  const sumOk = sumInput.trim() !== '' && Number.isFinite(sum) && sum > 0;
  const perWallet = sumOk ? sum / count : null;
  const perWalletNative = perWallet !== null && nativeUsd > 0 ? perWallet / nativeUsd : null;
  const impactPct = perWallet !== null && liquidityUsd > 0 ? (perWallet / (liquidityUsd / 2)) * 100 : null;
  const belowMin = perWallet !== null && minPerWallet !== null && perWallet < minPerWallet - 1e-9;
  // rezerwa na opłaty: kupno + późniejsza sprzedaż z każdego portfela
  const reserveNative = SWAP_FEE_NATIVE[kind] * 2;

  // presety przeliczają się przy zmianie liczby holderów
  useEffect(() => {
    if (preset === 'min' && minPerWallet !== null) setSum(fmtInput(minPerWallet * count), 'min');
    if (preset === 'optimal' && optimalPerWallet !== null) setSum(fmtInput(optimalPerWallet * count), 'optimal');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, minPerWallet, optimalPerWallet]);

  const running = !!run?.running;
  const startBlocker = !session
    ? 'Brak aktywnej sesji — uruchom ją na zakładce Start'
    : !token
      ? 'Sesja nie ma tokena'
      : missing > 0
        ? `Za mało portfeli (brakuje ${missing})`
        : !sumOk
          ? 'Ustaw sumę na zakupy'
          : null;
  const start = async () => {
    const r = await api.post<{ run: HoldersRun }>('/api/holders/start', { count, sumUsd: sum });
    setRun(r.run);
    toast(`Holderzy kupują ${r.run.token.symbol}: ${r.run.count} portfeli po ${fmtUsd(r.run.perWalletUsd)}`, 'ok');
  };
  const stop = async () => {
    const r = await api.post<{ run: HoldersRun | null }>('/api/holders/stop');
    setRun(r.run);
    toast('Zatrzymuję — trwające transakcje dokończą się', 'info');
  };
  const closeNow = async () => {
    const r = await api.post<{ run: HoldersRun | null }>('/api/holders/close');
    setRun(r.run);
    toast('Zamykam pozycje holderów teraz', 'info');
  };
  const now = useNow(1000);
  const openNow = run ? run.items.filter((i) => i.close === 'open' || i.close === 'selling').length : 0;
  const itemOf = new Map((run?.items ?? []).map((i) => [i.walletId, i]));
  const done = run ? run.items.filter((i) => i.status !== 'pending' && i.status !== 'buying').length : 0;

  const balanceOf = (w: TradingWallet | null) => (w ? (wallet.extra.find((x) => x.id === w.id)?.nativeBalance ?? null) : null);
  const pct = ((count - 1) / (MAX_HOLDERS - 1)) * 100;

  return (
    <div className="big-ui holders">
      <PageHeader
        icon={PageIcons.users}
        title="Holders"
        desc="Wygenerowane konta pump.fun (pary portfeli BNB + Solana) jako posiadacze tokena sesji. Ustaw, ilu holderów ma kupić token i jaką łączną kwotą."
      />

      <Panel
        title="Plan holderów"
        info={
          <>
            Do zakupu idą pierwsze wybrane konta z listy poniżej, w sieci tokena sesji ({kind === 'solana' ? 'Solana' : 'BNB'}). <b>Min</b> — najniższa sensowna kwota na portfel: opłaty kupna i
            sprzedaży ({fmtSol(SWAP_FEE_NATIVE[kind], false, nativeSymbol)} za swap) zjadają najwyżej {MAX_FEE_SHARE * 100}% zakupu, nie mniej niż ${MIN_FLOOR_USD} i co najmniej 1 token.{' '}
            <b>Optymalne</b> — ok. 3× minimum (albo min. kwota z Ustawień → Handel), ale tak, żeby jeden zakup ruszał cenę o najwyżej ~1% (≈ {OPTIMAL_LIQUIDITY_SHARE * 100}% płynności puli).
          </>
        }
      >
        <div className="col" style={{ gap: 18 }}>
          <div className="holders-token small">
            {token ? (
              <>
                Token sesji: <b>{token.symbol}</b> <span className="muted">({token.name})</span> · cena <b className="mono">{priceUsd ? `$${priceUsd.toPrecision(3)}` : '—'}</b> · płynność{' '}
                <b className="mono">{liquidityUsd ? fmtUsd(liquidityUsd) : '—'}</b> · {nativeSymbol} <b className="mono">{nativeUsd ? fmtUsd(nativeUsd) : '—'}</b>
              </>
            ) : (
              <span className="warn-text">Brak tokena sesji — ustaw token na zakładce Start, żeby policzyć presety kwot.</span>
            )}
          </div>

          <label className="field">
            <span className="field-label">
              Liczba holderów
              <b className="mono holders-count">{count}</b>
              <span className="faint">/ {available} wygenerowanych</span>
            </span>
            <div className="holders-slider">
              <span className="faint mono">1</span>
              <input
                type="range"
                min={1}
                max={MAX_HOLDERS}
                step={1}
                value={count}
                onChange={(e) => setCount(Number(e.target.value))}
                style={{ '--p': `${pct}%`, '--avail': `${Math.min(100, ((Math.max(available, 1) - 1) / (MAX_HOLDERS - 1)) * 100)}%` } as React.CSSProperties}
                className={missing ? 'over' : ''}
                aria-label="Liczba holderów"
              />
              <span className="faint mono">{MAX_HOLDERS}</span>
            </div>
          </label>
          {missing > 0 && (
            <div className="warn-box spread">
              <span>
                Za mało portfeli: wybrano <b>{count}</b>, a wygenerowanych kont {kind === 'solana' ? 'Solana' : 'BNB'} jest <b>{available}</b> — brakuje <b>{missing}</b>.
              </span>
              <a className="btn btn-sm" href="#account">
                Wygeneruj w Kontach →
              </a>
            </div>
          )}

          <div className="field">
            <span className="field-label">Suma na zakupy (USD)</span>
            <div className="row">
              <input className="holders-sum mono" inputMode="decimal" placeholder="np. 50" value={sumInput} onChange={(e) => setSum(e.target.value.replace(/[^0-9.,]/g, ''))} aria-label="Suma w USD" />
              <div className="seg">
                <button
                  type="button"
                  className={preset === 'min' ? 'on' : ''}
                  disabled={minPerWallet === null}
                  title={minPerWallet !== null ? `${fmtUsd(minPerWallet)} × ${count} portfeli` : 'Brak tokena sesji albo kursu'}
                  onClick={() => minPerWallet !== null && setSum(fmtInput(minPerWallet * count), 'min')}
                >
                  Min{minPerWallet !== null ? ` · ${fmtUsd(minPerWallet * count)}` : ''}
                </button>
                <button
                  type="button"
                  className={preset === 'optimal' ? 'on' : ''}
                  disabled={optimalPerWallet === null}
                  title={optimalPerWallet !== null ? `${fmtUsd(optimalPerWallet)} × ${count} portfeli` : 'Brak tokena sesji albo kursu'}
                  onClick={() => optimalPerWallet !== null && setSum(fmtInput(optimalPerWallet * count), 'optimal')}
                >
                  Optymalne{optimalPerWallet !== null ? ` · ${fmtUsd(optimalPerWallet * count)}` : ''}
                </button>
              </div>
            </div>
          </div>

          <div className="kpis">
            <div className="kpi">
              <div className="kpi-label">Na jeden portfel</div>
              <div className="kpi-value mono">{perWallet !== null ? fmtUsd(perWallet) : '—'}</div>
              <div className="small faint">{perWalletNative !== null ? fmtSol(perWalletNative, false, nativeSymbol) : ' '}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Min. na portfel</div>
              <div className="kpi-value mono">{minPerWallet !== null ? fmtUsd(minPerWallet) : '—'}</div>
              <div className="small faint">optymalnie {optimalPerWallet !== null ? fmtUsd(optimalPerWallet) : '—'}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Ruch ceny / zakup</div>
              <div className={`kpi-value mono ${impactPct !== null && impactPct > 2 ? 'neg' : ''}`}>{impactPct !== null ? `~${impactPct.toFixed(2)}%` : '—'}</div>
              <div className="small faint">szacunek z płynności</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Rezerwa na opłaty</div>
              <div className="kpi-value mono">{fmtSol(reserveNative, false, nativeSymbol)}</div>
              <div className="small faint">na portfel (kupno + sprzedaż)</div>
            </div>
          </div>
          {belowMin && (
            <div className="warn-box">
              {fmtUsd(perWallet)} na portfel to mniej niż minimum {fmtUsd(minPerWallet)} — opłaty zjedzą zbyt dużą część zakupu. Podnieś sumę albo zmniejsz liczbę holderów.
            </div>
          )}
          {thinLiquidity && (
            <div className="warn-box">
              Płynność puli ({fmtUsd(liquidityUsd)}) jest mała — nawet minimalny zakup ruszy cenę o ponad 1%. Preset „Optymalne” = minimum.
            </div>
          )}
        </div>
      </Panel>

      <Panel
        title="Uruchomienie"
        info="Start: bot bierze token sesji, liczy kurs i z każdego z wybranych portfeli kupuje token za kwotę z planu (suma ÷ liczba holderów) — przez Jupiter (Solana) albo PancakeSwap / LI.FI (BNB). Portfele bez środków (kwota + rezerwa na opłaty) są pomijane. Po 5 minutach od startu bot sam zamyka pozycje: wstrzymuje dalsze zakupy i sprzedaje token ze wszystkich portfeli, które go kupiły (także po restarcie serwera). Stop zatrzymuje tylko zakupy; „Zamknij teraz” sprzedaje od razu. To nie są pozycje handlowe sesji — nie liczą się do jej limitów."
      >
        <div className="holders-run">
          <div className="holders-run-ctl">
            {running ? (
              <>
                {run!.phase === 'buying' && (
                  <ActionButton className="btn-red holders-run-btn" disabled={run?.stopRequested} onClick={stop} title="Wstrzymaj kolejne zakupy — kupione pozycje zamkną się w terminie">
                    {run?.stopRequested ? 'Zatrzymuję…' : '■ Stop'}
                  </ActionButton>
                )}
                <ActionButton className="holders-run-btn" disabled={run!.phase === 'closing'} onClick={closeNow} title="Sprzedaj token ze wszystkich portfeli holderów od razu">
                  {run!.phase === 'closing' ? 'Zamykam…' : 'Zamknij teraz'}
                </ActionButton>
              </>
            ) : (
              <button className="btn btn-primary holders-run-btn" disabled={!!startBlocker} title={startBlocker ?? undefined} onClick={() => setConfirming(true)}>
                ▶ Start
              </button>
            )}
            <span className="small muted">
              {running
                ? `${PHASE_LABEL[run!.phase]} ${run!.token.symbol} · ${run!.count} portfeli po ${fmtUsd(run!.perWalletUsd)}${run!.mode === 'paper' ? ' · PAPER' : ''}`
                : startBlocker ?? `Gotowe: ${count} portfeli po ${fmtUsd(perWallet)} (${session?.mode === 'live' ? 'LIVE — prawdziwe środki' : 'PAPER — symulacja'})`}
            </span>
          </div>
          <div className="holders-counter">
            <div>
              <div className="kpi-label">Otwarte pozycje</div>
              <div className="holders-counter-big mono">
                <span className="pos">{run ? openNow : 0}</span>
                <span className="faint"> / {run?.count ?? count}</span>
              </div>
            </div>
            {running && run!.phase !== 'closing' && (
              <div title="Automatyczne zamknięcie pozycji">
                <div className="kpi-label">Zamknięcie za</div>
                <div className="holders-counter-big mono">{fmtLeft(run!.closeAt - now)}</div>
              </div>
            )}
            {run && (
              <div className="holders-counter-side small">
                <span>
                  Kupione <b>{run.opened}</b> · zamknięte <b>{run.closed}</b>
                  {run.closeFailed > 0 && (
                    <>
                      {' '}
                      · <b className="neg">{run.closeFailed} nieudane</b>
                    </>
                  )}
                </span>
                {run.proceedsNative > 0 && (
                  <span>
                    Ze sprzedaży <b className="mono">{fmtSol(run.proceedsNative, false, run.token.nativeSymbol)}</b>
                  </span>
                )}
                <span>
                  Pominięte <b className={run.skipped ? 'warn-text' : ''}>{run.skipped}</b>
                </span>
                <span>
                  Błędy <b className={run.failed ? 'neg' : ''}>{run.failed}</b>
                </span>
                <span className="faint">
                  {run.running ? `w toku ${done}/${run.count}` : `zakończono ${new Date(run.finishedAt ?? run.startedAt).toLocaleTimeString('pl-PL')}`}
                </span>
              </div>
            )}
          </div>
        </div>
        {run && (
          <div className="holders-progress" title={`${done} z ${run.count} portfeli rozstrzygniętych`}>
            <span className="ok" style={{ width: `${(run.opened / run.count) * 100}%` }} />
            <span className="bad" style={{ width: `${((run.failed + run.skipped) / run.count) * 100}%` }} />
          </div>
        )}
      </Panel>

      {confirming && (
        <ConfirmModal
          title="Uruchomić zakupy holderów?"
          confirmLabel={`Kup z ${count} portfeli`}
          danger={session?.mode === 'live'}
          onConfirm={start}
          onClose={() => setConfirming(false)}
        >
          <div className="col" style={{ gap: 8 }}>
            <div>
              Token: <b>{token?.symbol}</b> · {count} portfeli po <b>{fmtUsd(perWallet)}</b>
              {perWalletNative !== null ? ` (${fmtSol(perWalletNative, false, nativeSymbol)})` : ''} · razem <b>{fmtUsd(sum)}</b>
            </div>
            {session?.mode === 'live' ? (
              <div className="warn-box">Sesja LIVE — to prawdziwe transakcje z prawdziwych środków, nie da się ich cofnąć.</div>
            ) : (
              <div className="info-box">Sesja PAPER — zakupy są symulowane, nic nie idzie do sieci.</div>
            )}
            <div className="small muted">Po 5 minutach od startu bot sam sprzeda token ze wszystkich portfeli, które go kupiły.</div>
            {belowMin && <div className="warn-box">Kwota na portfel jest poniżej minimum — opłaty zjedzą dużą część zakupu.</div>}
          </div>
        </ConfirmModal>
      )}

      <Panel
        title={`Wygenerowane portfele (${pairs.length})`}
        info="Konta pump.fun utworzone hurtowo w Kontach → Pump.fun → Wygenerowane. Każde to para portfeli o tej samej nazwie: Solana i BNB. Podświetlone wiersze to holderzy z bieżącego planu."
        flush
        actions={
          <ActionButton className="btn-icon" onClick={reload} title="Odśwież listę portfeli">
            ↻
          </ActionButton>
        }
      >
        {loadError ? (
          <div className="err-box" style={{ margin: 16 }}>
            Nie udało się wczytać portfeli: {loadError}
          </div>
        ) : !account ? (
          <div className="empty">Ładowanie…</div>
        ) : pairs.length === 0 ? (
          <div className="bots-empty" style={{ padding: '22px 16px' }}>
            <div className="muted">
              Brak wygenerowanych kont. Utwórz je w <a href="#account">Kontach</a> → Pump.fun → Wygenerowane → „+ Wygeneruj konta”.
            </div>
          </div>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 640 }}>
            <table className="bots-table">
              <thead>
                <tr>
                  <th className="num">#</th>
                  <th>Konto</th>
                  <th>Solana</th>
                  <th className="num">Saldo SOL</th>
                  <th>BNB</th>
                  <th className="num">Saldo BNB</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {pairs.map((p) => {
                  const idx = holders.indexOf(p);
                  const inPlan = idx >= 0 && idx < count;
                  const sol = balanceOf(p.solana);
                  const bnb = balanceOf(p.evm);
                  const enabled = !!(p.solana?.enabled || p.evm?.enabled);
                  const item = itemOf.get((kind === 'solana' ? p.solana : p.evm)?.id ?? -1);
                  return (
                    <tr key={p.label} className={inPlan ? 'bot-active' : ''}>
                      <td className="num mono faint">{idx >= 0 ? idx + 1 : '—'}</td>
                      <td>
                        <b>{p.label}</b>
                      </td>
                      <td className="mono">{p.solana ? <ExtLink href={addressUrl('solana', p.solana.address, 'address')}>{shortAddr(p.solana.address)}</ExtLink> : <span className="faint">—</span>}</td>
                      <td className="num mono">{sol !== null ? fmtSol(sol, false, 'SOL') : <span className="faint">—</span>}</td>
                      <td className="mono">{p.evm ? <ExtLink href={addressUrl('bsc', p.evm.address, 'address')}>{shortAddr(p.evm.address)}</ExtLink> : <span className="faint">—</span>}</td>
                      <td className="num mono">{bnb !== null ? fmtSol(bnb, false, 'BNB') : <span className="faint">—</span>}</td>
                      <td>
                        {item ? (
                          <span className="row" style={{ gap: 6, flexWrap: 'nowrap' }} title={item.error ?? undefined}>
                            {item.close && item.close !== 'open' ? (
                              <Badge tone={CLOSE_BADGE[item.close][1]} dot={item.close === 'selling'} pulse={item.close === 'selling'}>
                                {CLOSE_BADGE[item.close][0]}
                              </Badge>
                            ) : (
                              <Badge tone={ITEM_BADGE[item.status][1]} dot={item.status === 'opened' || item.status === 'buying'} pulse={item.status === 'buying'}>
                                {ITEM_BADGE[item.status][0]}
                              </Badge>
                            )}
                            {item.txSignature && run && (
                              <ExtLink className="small" href={txUrl(run.token.chain, item.txSignature)} title="Transakcja kupna">
                                kupno ↗
                              </ExtLink>
                            )}
                            {item.sellTx && run && (
                              <ExtLink className="small" href={txUrl(run.token.chain, item.sellTx)} title="Transakcja sprzedaży">
                                sprzedaż ↗
                              </ExtLink>
                            )}
                          </span>
                        ) : inPlan ? (
                          <Badge tone="green" dot>
                            holder
                          </Badge>
                        ) : enabled ? (
                          <Badge tone="blue">włączony</Badge>
                        ) : (
                          <Badge tone="gray">wyłączony</Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {account && pairs.length > 0 && (
          <div className="small faint" style={{ padding: '10px 16px' }}>
            <InfoTip>Salda pochodzą z bieżącego odczytu panelu; portfele BNB mają saldo tylko na monitorowanej sieci EVM.</InfoTip> W planie: {Math.min(count, available)} z {available} kont
            {kind === 'solana' ? ' Solana' : ' BNB'}.
          </div>
        )}
      </Panel>
    </div>
  );
}
