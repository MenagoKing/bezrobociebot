import { Fragment, useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { InfoTip, PageHeader, PageIcons } from '../components/ui.tsx';
import { fmtAgo, fmtUsd, shortAddr } from '../format.ts';

// Zakładka „Overview”: ile dolarów jest na każdym portfelu bota — osobno sieć Solana i BNB Chain, z podziałem
// na monety, cash, otwarte pozycje i pozostałości. Dane z łańcucha zbiera serwer (GET /api/overview).

type Chain = 'solana' | 'bsc';
type Kind = 'native' | 'cash' | 'position' | 'leftover';
interface Asset {
  symbol: string;
  address: string | null;
  amount: number;
  usd: number;
  kind: Kind;
}
interface Wallet {
  id: number;
  label: string;
  address: string;
  chain: Chain;
  platform: string | null;
  enabled: boolean;
  native: number;
  cash: number;
  positions: number;
  leftovers: number;
  total: number;
  assets: Asset[];
  error: string | null;
}
interface Sums {
  native: number;
  nativeAmount: number;
  cash: number;
  positions: number;
  leftovers: number;
  total: number;
  wallets: number;
  withFunds: number;
}
interface Snapshot {
  updatedAt: number;
  durationMs: number;
  prices: { SOL: number; BNB: number };
  total: number;
  chains: Record<Chain, Sums>;
  platforms: Record<string, number>;
  wallets: Wallet[];
  unreadable: number;
  unpriced: number;
  positionSymbols: string[];
}
interface Status {
  snapshot: Snapshot | null;
  running: boolean;
  progress: string | null;
  error: string | null;
}

const PLATFORM: Record<string, string> = { fomo: 'FOMO', pumpfun: 'pump.fun', gmgn: 'GMGN', inne: 'Bez platformy' };
const CHAIN: Record<Chain, { name: string; coin: string; color: string }> = {
  solana: { name: 'Sieć Solana', coin: 'SOL', color: '#9b7cf0' },
  bsc: { name: 'Sieć BNB Chain', coin: 'BNB', color: '#f3ba2f' },
};
const KIND: Record<Kind, { label: string; color: string }> = {
  native: { label: 'Monety', color: 'var(--accent)' },
  cash: { label: 'Cash (USDC/USDT)', color: 'var(--green)' },
  position: { label: 'Otwarte pozycje', color: 'var(--cyan)' },
  leftover: { label: 'Pozostałości', color: 'var(--faint)' },
};
const usd = (v: number) => fmtUsd(v);
const amt = (v: number) => v.toLocaleString('pl-PL', { maximumFractionDigits: v >= 1000 ? 0 : v >= 1 ? 2 : 4 });

/** pasek składu: ile z sumy to monety / cash / pozycje / pozostałości */
function MixBar({ parts }: { parts: [Kind, number][] }) {
  const total = parts.reduce((a, [, v]) => a + v, 0);
  if (!(total > 0)) return <div className="ovf-bar" />;
  return (
    <div className="ovf-bar">
      {parts.map(([k, v]) => (v > 0 ? <span key={k} style={{ width: `${(v / total) * 100}%`, background: KIND[k].color }} title={`${KIND[k].label}: ${usd(v)}`} /> : null))}
    </div>
  );
}

function ChainCard({ chain, sums, price, open, onToggle, positionSymbols }: { chain: Chain; sums: Sums; price: number; open: boolean; onToggle: () => void; positionSymbols: string[] }) {
  const c = CHAIN[chain];
  const rows: [Kind, number, string][] = [
    ['native', sums.native, `${amt(sums.nativeAmount)} ${c.coin}`],
    ['cash', sums.cash, chain === 'solana' ? 'w tym cash FOMO' : 'na portfelach BNB'],
    ['position', sums.positions, positionSymbols.length ? positionSymbols.join(', ') : 'token calloutów / sesji'],
    ['leftover', sums.leftovers, 'tokeny ze starych sesji'],
  ];
  return (
    <section className="ovf-chain" style={{ '--chain': c.color } as React.CSSProperties}>
      <div className="ovf-chain-head">
        <span className="ovf-chain-name">
          <i />
          {c.name}
        </span>
        <span className="ovf-chain-price">
          1 {c.coin} = {usd(price)}
        </span>
      </div>
      <div className="ovf-chain-total">{usd(sums.total)}</div>
      <MixBar parts={rows.map(([k, v]) => [k, v])} />
      <div className="ovf-rows">
        {rows.map(([k, v, sub]) => (
          <div key={k} className="ovf-row">
            <span className="ovf-dot" style={{ background: KIND[k].color }} />
            <span className="ovf-row-label">
              {KIND[k].label}
              <small>{sub}</small>
            </span>
            <b className={v > 0 ? '' : 'faint'}>{usd(v)}</b>
          </div>
        ))}
      </div>
      <button type="button" className="ovf-toggle" onClick={onToggle}>
        {open ? 'Ukryj portfele ▴' : `Pokaż portfele (${sums.withFunds} z saldem z ${sums.wallets}) ▾`}
      </button>
    </section>
  );
}

function WalletTable({ chain, wallets }: { chain: Chain; wallets: Wallet[] }) {
  const [showEmpty, setShowEmpty] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const list = wallets.filter((w) => w.chain === chain);
  const shown = showEmpty ? list : list.filter((w) => w.total >= 0.01 || w.error);
  const coin = CHAIN[chain].coin;
  const toggle = (id: number) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const cell = (v: number) => (v >= 0.01 ? usd(v) : <span className="faint">—</span>);
  return (
    <section className="panel ovf-table">
      <div className="panel-head">
        <div className="panel-title">
          {CHAIN[chain].name} — portfele ({shown.length}
          {shown.length !== list.length ? ` z ${list.length}` : ''})
        </div>
        <label className="row small muted" style={{ gap: 6, cursor: 'pointer' }}>
          <input type="checkbox" checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} />
          pokaż puste
        </label>
      </div>
      <div className="panel-body flush">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Konto</th>
                <th>Platforma</th>
                <th className="num">{coin}</th>
                <th className="num">Cash</th>
                <th className="num">Pozycje</th>
                <th className="num">Pozostałości</th>
                <th className="num">Razem</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((w) => (
                <Fragment key={w.id}>
                  <tr className="ovf-wrow" onClick={() => toggle(w.id)} title="Kliknij, żeby zobaczyć, co jest na portfelu">
                    <td>
                      <span className="ovf-caret">{expanded.has(w.id) ? '▾' : '▸'}</span>
                      <b>{w.label}</b>
                      {!w.enabled && <span className="faint small"> · wyłączony</span>}
                      <div className="mono faint small">{shortAddr(w.address, 5)}</div>
                    </td>
                    <td className="muted">{w.platform ? (PLATFORM[w.platform] ?? w.platform) : '—'}</td>
                    <td className="num mono">{cell(w.native)}</td>
                    <td className="num mono">{cell(w.cash)}</td>
                    <td className="num mono">{cell(w.positions)}</td>
                    <td className="num mono">{cell(w.leftovers)}</td>
                    <td className="num mono">
                      <b>{usd(w.total)}</b>
                      {w.error && (
                        <div className="warn-text small" title={w.error}>
                          odczyt niepełny
                        </div>
                      )}
                    </td>
                  </tr>
                  {expanded.has(w.id) && (
                    <tr className="ovf-assets">
                      <td colSpan={7}>
                        {w.assets.length ? (
                          <div className="ovf-asset-list">
                            {w.assets.map((a, i) => (
                              <span key={i} className="ovf-asset">
                                <span className="ovf-dot" style={{ background: KIND[a.kind].color }} />
                                <b>{a.symbol}</b>
                                <span className="mono muted">{amt(a.amount)}</span>
                                <span className="mono">{usd(a.usd)}</span>
                                <span className="faint small">{KIND[a.kind].label.toLowerCase()}</span>
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="faint">Pusty portfel.</span>
                        )}
                        <div className="mono faint small" style={{ marginTop: 6 }}>
                          {w.address}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function Funds() {
  const [st, setSt] = useState<Status | null>(null);
  const [open, setOpen] = useState<Record<Chain, boolean>>({ solana: false, bsc: false });
  const load = useCallback(() => api.get<Status>('/api/overview').then(setSt).catch(() => {}), []);
  useEffect(() => {
    void load();
    const t = setInterval(load, st?.running ? 5_000 : 30_000);
    return () => clearInterval(t);
  }, [load, st?.running]);
  const refresh = () => api.post<Status>('/api/overview/refresh').then(setSt).catch(() => {});
  const s = st?.snapshot ?? null;
  const all: [Kind, number][] = s
    ? [
        ['native', s.chains.solana.native + s.chains.bsc.native],
        ['cash', s.chains.solana.cash + s.chains.bsc.cash],
        ['position', s.chains.solana.positions + s.chains.bsc.positions],
        ['leftover', s.chains.solana.leftovers + s.chains.bsc.leftovers],
      ]
    : [];
  return (
    <div className="big-ui ovf">
      <PageHeader icon={PageIcons.list} title="Overview" desc="Ile dokładnie pieniędzy jest na wszystkich portfelach bota — prosto z blockchaina." />

      <section className="ovf-hero">
        <div>
          <div className="ovf-hero-label">
            Wszystko razem
            <InfoTip>
              Liczone: SOL i BNB na portfelach, cash (USDC/USDT na Solanie — to „Cash” FOMO — i na BNB Chain), tokeny otwartych pozycji ({s?.positionSymbols.join(', ') || 'token calloutów / sesji'}) oraz pozostałości po starych sesjach, po bieżącej cenie rynkowej (DexScreener). Nie liczone: tokeny bez ceny ({s?.unpriced ?? 0}, warte ~$0) i środki trzymane wewnątrz samych platform, jeśli nie leżą na portfelu bota.
            </InfoTip>
          </div>
          <div className="ovf-hero-total">{s ? usd(s.total) : '—'}</div>
          <div className="ovf-hero-sub">
            {s ? `Odczyt z blockchaina ${fmtAgo(s.updatedAt)} · ${s.wallets.length} portfeli` : st?.running ? 'Trwa pierwszy odczyt sald…' : 'Brak odczytu — kliknij „Odśwież”.'}
          </div>
        </div>
        <div className="ovf-hero-side">
          <button className="btn btn-primary" disabled={!!st?.running} onClick={() => void refresh()}>
            {st?.running ? `Odczytuję… ${st.progress ?? ''}` : 'Odśwież teraz'}
          </button>
          <span className="faint small">{st?.running ? 'Trwa ok. 4–6 min (limity publicznych RPC)' : 'Samo odświeża się co 15 min'}</span>
          {st?.error && <span className="warn-text small">Ostatni odczyt nieudany: {st.error}</span>}
        </div>
        {s && (
          <div className="ovf-hero-mix">
            <MixBar parts={all} />
            <div className="ovf-legend">
              {all.map(([k, v]) => (
                <span key={k}>
                  <span className="ovf-dot" style={{ background: KIND[k].color }} />
                  {KIND[k].label} <b className="mono">{usd(v)}</b>
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      {s && (
        <>
          <div className="ovf-chains">
            {(['solana', 'bsc'] as const).map((c) => (
              <ChainCard key={c} chain={c} sums={s.chains[c]} price={c === 'solana' ? s.prices.SOL : s.prices.BNB} open={open[c]} onToggle={() => setOpen((o) => ({ ...o, [c]: !o[c] }))} positionSymbols={s.positionSymbols} />
            ))}
          </div>

          {(['solana', 'bsc'] as const).map((c) => (open[c] ? <WalletTable key={c} chain={c} wallets={s.wallets} /> : null))}

          <section className="ovf-platforms">
            <span className="ovf-hero-label">Wg platformy konta</span>
            {Object.entries(s.platforms)
              .sort((a, b) => b[1] - a[1])
              .map(([p, v]) => (
                <span key={p} className="ovf-plat">
                  {PLATFORM[p] ?? p} <b className="mono">{usd(v)}</b>
                </span>
              ))}
          </section>

          {s.unreadable > 0 && <div className="ovf-note warn-text">{s.unreadable} portfeli odczytanych niepełnie (limit RPC) — odśwież za chwilę.</div>}
        </>
      )}
    </div>
  );
}
