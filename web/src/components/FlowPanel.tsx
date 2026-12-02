import type { MarketSnapshot } from '../../../shared/types.ts';
import { fmtAgo, fmtCompact, shortAddr } from '../format.ts';
import { useStore } from '../store.ts';
import { Badge, Panel, useNow } from './ui.tsx';

/** „1 transakcja”, „3 transakcje”, „5 transakcji”. */
const txWord = (n: number) => `${n} ${n === 1 ? 'transakcja' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'transakcje' : 'transakcji'}`;

const usd = (v: number) => `${v.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;

/** Poniżej tego ruchu (DexScreener, ostatnie 5 min) token jest za cichy, żeby Kontra miała na co reagować. */
const QUIET_TOKEN_TXNS_5M = 10;
const QUIET_TOKEN_VOLUME_5M = 100;

/** Ostrzeżenie przed tokenem bez ruchu — przed startem Kontry i w trakcie sesji. */
export function QuietTokenWarning({ snapshot, className = '' }: { snapshot: MarketSnapshot | null | undefined; className?: string }) {
  if (!snapshot) return null;
  const txns = snapshot.buys5m + snapshot.sells5m;
  if (txns >= QUIET_TOKEN_TXNS_5M && snapshot.volume5mUsd >= QUIET_TOKEN_VOLUME_5M) return null;
  return (
    <div className={`warn-box small ${className}`}>
      <b>Ten token jest bardzo cichy:</b> {fmtCompact(snapshot.volume5mUsd)} $ obrotu i {txWord(txns)} w ostatnich 5 min. Kontra reaguje na ruch innych — tu bot może długo nic nie robić. Tryb cichego rynku obniży progi,
      ale ruchu nie stworzy; lepiej wybrać token z większym obrotem.
    </div>
  );
}

/**
 * Taktyka Kontra: co bot widzi na rynku. Fala sprzedaży/kupna w oknie obserwacji (wszystkie transakcje, też z Twoich portfeli;
 * bez zleceń samego bota), tryb cichego rynku, dynamiczne TP/SL, ostatnia decyzja bota i lista ostatnich transakcji.
 */
export function FlowPanel() {
  const trading = useStore((s) => s.settings.trading);
  const trades = useStore((s) => s.market.flow) ?? [];
  const snapshot = useStore((s) => s.market.snapshot);
  const flow = useStore((s) => s.bot.flow);
  const now = useNow(1000);
  if (trading.entryMode !== 'counterflow') return null;

  // progi obowiązujące teraz — na cichym rynku obniżone (starszy serwer: z ustawień)
  const quiet = !!flow?.quiet;
  const minUsd = flow?.minTradeUsd ?? trading.flowMinTradeUsd;
  const windowSec = flow?.windowSec ?? trading.flowWindowSeconds;
  const need = flow?.triggerCount ?? trading.flowTriggerCount;
  // liczą się tylko transakcje od progu, z okna i nowsze niż ostatnia reakcja bota
  const countedFrom = Math.max(now - windowSec * 1000, flow?.consumedTs ?? 0);
  const list = trades.slice(-14).reverse();
  const streak = flow?.streak;
  const quietMin = Math.round(trading.flowQuietWindowSeconds / 60);
  const flowUsd = (flow?.sellUsd ?? 0) + (flow?.buyUsd ?? 0);
  const sellShare = flowUsd > 0 ? ((flow?.sellUsd ?? 0) / flowUsd) * 100 : 50;
  const maxLog = Math.max(1, ...list.map((t) => Math.log10(1 + t.usd)));

  return (
    <Panel
      title="Przepływ transakcji"
      actions={
        <span className="small faint">
          {quiet && <Badge tone="amber">Cichy rynek</Badge>} transakcje ≥{minUsd} $ · okno {windowSec} s
        </span>
      }
      flush
    >
      <QuietTokenWarning snapshot={snapshot} className="flush" />
      {quiet && flow && (
        <div className="flow-quiet small">
          <b>Tryb cichego rynku:</b> tylko {txWord(flow.activity ?? 0)} ≥{trading.flowMinTradeUsd} $ w {quietMin} min (próg {trading.flowQuietBelowTrades}). Bot liczy teraz transakcje od {minUsd} $, reaguje po {need} z
          rzędu w oknie {Math.round(windowSec / 60)} min i bierze mniejszy zysk (TP maks. 12%). Gdy ruch wróci, progi wrócą do normy.
        </div>
      )}
      <div className="fl-top">
        <div className="fl-meter">
          <div className="fl-sides">
            <div className={`fl-side sell${flow?.signal === 'buy' ? ' hot' : ''}`}>
              <span className="flow-k">Sprzedaże</span>
              <span className="fl-num">
                <b>{flow ? flow.sells : '—'}</b>
                <span className="mono">{flow ? usd(flow.sellUsd) : ''}</span>
              </span>
            </div>
            <div className="fl-verdict">
              {flow?.signal === 'buy' ? (
                <span className="fl-pill buy">Sygnał kupna</span>
              ) : flow?.signal === 'sell' ? (
                <span className="fl-pill sell">Sygnał sprzedaży</span>
              ) : (
                <span className="fl-pill">{flow ? 'Brak sygnału' : 'Czekam na dane'}</span>
              )}
            </div>
            <div className={`fl-side buy${flow?.signal === 'sell' ? ' hot' : ''}`}>
              <span className="flow-k">Kupna</span>
              <span className="fl-num">
                <span className="mono">{flow ? usd(flow.buyUsd) : ''}</span>
                <b>{flow ? flow.buys : '—'}</b>
              </span>
            </div>
          </div>
          <div className="fl-bar" title="Udział wartości sprzedaży (czerwone) i kupna (zielone) w oknie">
            <div className="fl-bar-sell" style={{ width: `${sellShare}%` }} />
          </div>
          <div className="fl-streak">
            <span className="flow-k">Seria</span>
            <span className="fl-dots" aria-hidden="true">
              {Array.from({ length: need }, (_, i) => (
                <span key={i} className={`fl-dot${streak && i < streak.count ? ` on ${streak.side}` : ''}`} />
              ))}
            </span>
            <span className="small">
              {streak ? (
                <>
                  <b className={streak.side === 'sell' ? 'neg' : 'pos'}>
                    {streak.count} × {streak.side === 'sell' ? 'sprzedaż' : 'kupno'}
                  </b>{' '}
                  <span className="muted mono">{usd(streak.usd)}</span>
                </>
              ) : (
                <span className="muted">brak</span>
              )}
            </span>
            <span className="small faint fl-rule">
              reakcja od {need} z rzędu albo przewagi ×{trading.flowDominanceMax > trading.flowDominance ? `${trading.flowDominance}–${trading.flowDominanceMax}` : trading.flowDominance}
            </span>
          </div>
        </div>
        <div className="fl-levels">
          <span className="flow-k">Cele pozycji teraz</span>
          <div className="fl-level">
            <span className="muted">Take profit</span>
            <b className="pos mono">{flow ? `+${flow.takeProfitPct}%` : '—'}</b>
          </div>
          <div className="fl-level">
            <span className="muted">Stop loss</span>
            <b className="neg mono">{flow ? `−${flow.stopLossPct}%` : '—'}</b>
          </div>
          <span className="small faint">{flow ? `zmienność ${flow.volatilityPct}%${quiet ? ' · cichy rynek' : ''}` : 'po starcie bota'}</span>
        </div>
      </div>
      {list.length ? (
        <div className="fl-list">
          <div className="fl-list-head">
            <span>Ostatnie transakcje</span>
            <span className="faint">przygaszone = nie liczą się do sygnału</span>
          </div>
          {list.map((t) => (
            <div key={t.id} className={`fl-row ${t.side}${t.usd < minUsd || t.ts <= countedFrom ? ' old' : ''}${t.own ? ' own' : ''}`}>
              <span className="fl-row-side">{t.side === 'buy' ? 'Kupno' : 'Sprzedaż'}</span>
              <b className="mono fl-row-usd">{usd(t.usd)}</b>
              <span className="fl-row-size" aria-hidden="true">
                <span style={{ width: `${Math.max(4, (Math.log10(1 + t.usd) / maxLog) * 100)}%` }} />
              </span>
              <span className="mono small faint fl-row-wallet" title={t.wallet}>
                {t.bot ? 'Bot' : t.own ? 'Twój portfel' : shortAddr(t.wallet)}
              </span>
              <span className="small faint fl-row-ago">{fmtAgo(t.ts, now)}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="muted small" style={{ padding: '14px 16px' }}>
          Czekam na transakcje z rynku (GeckoTerminal podaje je co ~30 s)…
        </div>
      )}
    </Panel>
  );
}
