import { fmtAgo, shortAddr } from '../format.ts';
import { useStore } from '../store.ts';
import { Badge, Panel, useNow } from './ui.tsx';

const usd = (v: number) => `${v.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;

/**
 * Taktyka Kontra: co bot widzi na rynku. Fala sprzedaży/kupna w oknie obserwacji (wszystkie transakcje, też z Twoich portfeli;
 * bez zleceń samego bota), tryb cichego rynku, dynamiczne TP/SL, ostatnia decyzja bota i lista ostatnich transakcji.
 */
export function FlowPanel() {
  const trading = useStore((s) => s.settings.trading);
  const trades = useStore((s) => s.market.flow) ?? [];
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
  const flowUsd = (flow?.sellUsd ?? 0) + (flow?.buyUsd ?? 0);
  const sellShare = flowUsd > 0 ? ((flow?.sellUsd ?? 0) / flowUsd) * 100 : 50;
  const maxLog = Math.max(1, ...list.map((t) => Math.log10(1 + t.usd)));

  return (
    <Panel
      title="Przepływ transakcji"
      actions={
        <span className="small faint" title={`Bot liczy transakcje od ${minUsd} $ z ostatnich ${windowSec} s; reaguje po ${need} z rzędu albo przy przewadze ×${trading.flowDominanceMax > trading.flowDominance ? `${trading.flowDominance}–${trading.flowDominanceMax}` : trading.flowDominance}`}>
          {quiet && <Badge tone="amber">Cichy rynek</Badge>} ≥{minUsd} $ · {windowSec} s
        </span>
      }
      flush
    >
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
          </div>
        </div>
        <div className="fl-levels">
          <span className="flow-k">Cele pozycji</span>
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
          <div className="fl-list-head" title="Przygaszone transakcje nie liczą się do sygnału (za małe albo spoza okna)">
            <span>Ostatnie transakcje</span>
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
        <div className="fl-empty muted small">Czekam na transakcje z rynku…</div>
      )}
    </Panel>
  );
}
