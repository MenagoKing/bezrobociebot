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
  const signal = useStore((s) => s.bot.lastSignal);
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

  return (
    <Panel
      title="Przepływ transakcji — Kontra"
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
      <div className="flow-sum">
        <div className={`flow-box sell${flow?.signal === 'buy' ? ' hot' : ''}`}>
          <span className="flow-k">Sprzedaże</span>
          <b>{flow ? flow.sells : '—'}</b>
          <span className="small muted">{flow ? `${usd(flow.sellUsd)} · nowe w oknie` : 'czekam na dane'}</span>
          {flow?.signal === 'buy' && <span className="flow-tag">sygnał kupna</span>}
        </div>
        <div className={`flow-box buy${flow?.signal === 'sell' ? ' hot' : ''}`}>
          <span className="flow-k">Kupna</span>
          <b>{flow ? flow.buys : '—'}</b>
          <span className="small muted">{flow ? `${usd(flow.buyUsd)} · nowe w oknie` : 'czekam na dane'}</span>
          {flow?.signal === 'sell' && <span className="flow-tag">sygnał sprzedaży</span>}
        </div>
        <div className="flow-box">
          <span className="flow-k">TP / SL teraz</span>
          <b>
            {flow ? (
              <>
                <span className="pos">+{flow.takeProfitPct}%</span> / <span className="neg">−{flow.stopLossPct}%</span>
              </>
            ) : (
              '—'
            )}
          </b>
          <span className="small muted">{flow ? `zmienność ${flow.volatilityPct}%${quiet ? ' · cichy rynek' : ''}` : 'po starcie bota'}</span>
        </div>
      </div>
      {flow && (
        <div className="flow-streak small muted">
          Z rzędu teraz:{' '}
          {streak ? (
            <b className={streak.side === 'sell' ? 'neg' : 'pos'}>
              {streak.count} × {streak.side === 'sell' ? 'sprzedaż' : 'kupno'} ({usd(streak.usd)})
            </b>
          ) : (
            <b>—</b>
          )}{' '}
          · bot reaguje od {need} z rzędu albo przy przewadze ×{trading.flowDominanceMax > trading.flowDominance ? `${trading.flowDominance}–${trading.flowDominanceMax}` : trading.flowDominance} w oknie
        </div>
      )}
      {signal && (
        <div className="flow-signal">
          <b>Bot:</b> {signal}
        </div>
      )}
      {list.length ? (
        <div className="flow-list">
          <div className="flow-note small faint">Przygaszone: poniżej progu, spoza okna albo już wykorzystane przez bota.</div>
          {list.map((t) => (
            <div key={t.id} className={`flow-row${t.usd < minUsd || t.ts <= countedFrom ? ' old' : ''}${t.own ? ' own' : ''}`}>
              <Badge tone={t.side === 'buy' ? 'green' : 'red'}>{t.side === 'buy' ? 'Kupno' : 'Sprzedaż'}</Badge>
              <b className="mono">{usd(t.usd)}</b>
              <span className="mono small faint" title={t.wallet}>
                {t.bot ? 'Bot' : t.own ? 'Twój portfel' : shortAddr(t.wallet)}
              </span>
              <span className="grow" />
              <span className="small faint">{fmtAgo(t.ts, now)}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="muted small" style={{ padding: '12px 14px' }}>
          Czekam na transakcje z rynku (GeckoTerminal podaje je co ~30 s)…
        </div>
      )}
    </Panel>
  );
}
