import { useEffect, useMemo, useState } from 'react';
import type { AdvancedRange, AdvancedStats as Data, LedgerTotals } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { DataTable, Empty, Panel, Tabs } from '../components/ui.tsx';
import { fmtUsd, pnlClass } from '../format.ts';
import { chainName } from '../chains.ts';
import { SessionModal, SessionsTable, type SessionsTableRow } from './Statistics.tsx';

const RANGES: [AdvancedRange, string][] = [
  ['1h', '1 h'],
  ['3h', '3 h'],
  ['12h', '12 h'],
  ['24h', '24 h'],
  ['7d', 'Tydzień'],
  ['30d', '30 dni'],
  ['all', 'Całość'],
];

type Metric = 'volume' | 'costs' | 'result' | 'callouts';
const METRICS: [Metric, string][] = [
  ['volume', 'Wolumen'],
  ['costs', 'Koszty'],
  ['result', 'Wynik'],
  ['callouts', 'Callouty'],
];

const int = (v: number) => v.toLocaleString('pl-PL');
const costOf = (t: LedgerTotals) => t.gasUsd + Math.max(0, -t.calloutNetUsd);

/**
 * Statystyki zaawansowane: wszystko z księgi (transakcje bota live + callouty), w wybranym okresie — sumy, historia
 * w przedziałach czasu, podział na sieci i platformy calloutów, lista sesji. Przelewy i zasilenia kont nie wchodzą.
 */
export function AdvancedStats() {
  const [range, setRange] = useState<AdvancedRange>('24h');
  const [metric, setMetric] = useState<Metric>('volume');
  const [d, setD] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      void api
        .get<Data>(`/api/stats/advanced?range=${range}`)
        .then((x) => alive && (setD(x), setErr(null)))
        .catch((e) => alive && setErr(e instanceof Error ? e.message : String(e)));
    setD(null);
    load();
    const t = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [range]);

  const t = d?.totals;
  return (
    <>
      <Panel
        title="Statystyki zaawansowane"
        info="Liczone z księgi: transakcje bota (tylko live) oraz zakupy i sprzedaże pod callouty. Kwoty w USD z chwili każdej transakcji. Przelewy między kontami, zasilenia, mosty i wymiany na USDC nie są tu ani wolumenem, ani wynikiem."
      >
        <Tabs<AdvancedRange> tabs={RANGES} value={range} onChange={setRange} />
        {err && <div className="neg small">Błąd odczytu: {err}</div>}
        {!t ? (
          <Empty>Ładowanie…</Empty>
        ) : (
          <div className="stats-hero" style={{ marginTop: 12 }}>
            <Hero label="Wolumen" value={fmtUsd(t.volumeUsd)} sub={`bot ${fmtUsd(t.botVolumeUsd)} · callouty ${fmtUsd(t.calloutVolumeUsd)}`} />
            <Hero label="Callouty" value={int(t.calloutsPosted)} sub={`${int(t.trades)} transakcji · ${int(t.positionsOpened)} pozycji`} />
            <Hero label="Koszty" value={fmtUsd(costOf(t))} sub={`gas ${fmtUsd(t.gasUsd)} · callouty ${fmtUsd(Math.max(0, -t.calloutNetUsd))}`} />
            <Hero label="Wynik" value={fmtUsd(t.resultUsd, true)} sub={`handel ${fmtUsd(t.tradingUsd, true)} przed kosztami`} cls={pnlClass(t.resultUsd)} accent />
          </div>
        )}
      </Panel>

      {d && (
        <Panel title="Historia" actions={<Tabs<Metric> tabs={METRICS} value={metric} onChange={setMetric} />}>
          <HistoryChart d={d} metric={metric} />
        </Panel>
      )}

      {d && (
        <Panel title="Podział na sieci" flush>
          <DataTable
            rows={d.byChain}
            rowKey={(r) => r.chain}
            empty="Brak danych w tym okresie"
            columns={[
              { key: 'chain', label: 'Sieć', render: (r) => <b>{chainName(r.chain)}</b> },
              { key: 'vol', label: 'Wolumen', className: 'num', render: (r) => fmtUsd(r.volumeUsd), sort: (r) => r.volumeUsd },
              { key: 'bot', label: 'w tym bot', className: 'num', render: (r) => fmtUsd(r.botVolumeUsd) },
              { key: 'cv', label: 'w tym callouty', className: 'num', render: (r) => fmtUsd(r.calloutVolumeUsd) },
              { key: 'tx', label: 'Transakcje', className: 'num', render: (r) => int(r.trades) },
              { key: 'pos', label: 'Pozycje', className: 'num', render: (r) => int(r.positionsOpened) },
              { key: 'co', label: 'Callouty', className: 'num', render: (r) => int(r.calloutsPosted) },
              { key: 'gas', label: 'Gas', className: 'num', render: (r) => fmtUsd(r.gasUsd), sort: (r) => r.gasUsd },
              { key: 'cn', label: 'Callouty netto', className: 'num', render: (r) => <span className={pnlClass(r.calloutNetUsd)}>{fmtUsd(r.calloutNetUsd, true)}</span> },
              { key: 'tr', label: 'Handel', className: 'num', render: (r) => <span className={pnlClass(r.tradingUsd)}>{fmtUsd(r.tradingUsd, true)}</span> },
              { key: 'res', label: 'Wynik', className: 'num', render: (r) => <b className={pnlClass(r.resultUsd)}>{fmtUsd(r.resultUsd, true)}</b>, sort: (r) => r.resultUsd },
            ]}
          />
        </Panel>
      )}

      {d && (
        <Panel title="Callouty wg platformy" flush info="Opublikowane = callout widoczny na stronie. Nieudane = próby zakończone innym statusem. Wolumen i saldo dotyczą zakupów robionych przez platformę (FOMO za USDC, pump.fun „kup za”, GMGN z portfela) i sprzedaży po calloucie.">
          <DataTable
            rows={d.byPlatform}
            rowKey={(r) => r.platform}
            empty="Brak calloutów w tym okresie"
            columns={[
              { key: 'p', label: 'Platforma', render: (r) => <b>{r.platform}</b> },
              { key: 'ok', label: 'Opublikowane', className: 'num', render: (r) => int(r.posted), sort: (r) => r.posted },
              { key: 'bad', label: 'Nieudane', className: 'num', render: (r) => int(r.failed) },
              { key: 'vol', label: 'Wolumen', className: 'num', render: (r) => fmtUsd(r.volumeUsd) },
              { key: 'net', label: 'Zwrot − zakup', className: 'num', render: (r) => <span className={pnlClass(r.netUsd)}>{fmtUsd(r.netUsd, true)}</span> },
              { key: 'per', label: 'Koszt / callout', className: 'num', render: (r) => (r.posted ? fmtUsd(Math.max(0, -r.netUsd) / r.posted) : '—') },
            ]}
          />
        </Panel>
      )}

      {d && (
        <Panel title={`Sesje w okresie (${d.sessions.length})`} flush>
          <SessionsTable rows={d.sessions.map((s) => ({ ...s, status: s.status as SessionsTableRow["status"] }))} onOpen={setOpen} />
        </Panel>
      )}
      {open !== null && <SessionModal id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function Hero(props: { label: string; value: string; sub: string; cls?: string; accent?: boolean }) {
  return (
    <div className={`stats-hero-item${props.accent ? ' accent' : ''}`}>
      <div className="stats-hero-label">{props.label}</div>
      <div className={`stats-hero-value ${props.cls ?? ''}`}>{props.value}</div>
      <div className="stats-hero-sub">{props.sub}</div>
    </div>
  );
}

/** Słupki w przedziałach czasu (SVG, bez biblioteki): wolumen bot/callouty, koszty gas/callouty, wynik ±, callouty. */
function HistoryChart({ d, metric }: { d: Data; metric: Metric }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = d.series;
  const vals = useMemo(
    () =>
      pts.map((p) => {
        const t = p.totals;
        if (metric === 'volume') return [t.botVolumeUsd, t.calloutVolumeUsd];
        if (metric === 'costs') return [t.gasUsd, Math.max(0, -t.calloutNetUsd)];
        if (metric === 'callouts') return [t.calloutsPosted, 0];
        return [t.resultUsd, 0];
      }),
    [pts, metric],
  );
  if (pts.length === 0) return <Empty>Brak danych</Empty>;
  const W = 900;
  const H = 220;
  const pad = 4;
  const signed = metric === 'result';
  const max = Math.max(1e-9, ...vals.map(([a, b]) => (signed ? Math.abs(a) : a + b)));
  const zero = signed ? H / 2 : H;
  const scale = (signed ? H / 2 - pad : H - pad) / max;
  const bw = W / pts.length;
  const fmt = (v: number) => (metric === 'callouts' ? int(v) : fmtUsd(v, signed));
  const label = (ts: number) => {
    const dt = new Date(ts);
    return d.bucketMs >= 86_400_000 ? dt.toLocaleDateString('pl-PL', { day: '2-digit', month: '2-digit' }) : dt.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  };
  const names = metric === 'volume' ? ['bot', 'callouty'] : metric === 'costs' ? ['gas', 'callouty'] : [metric === 'callouts' ? 'callouty' : 'wynik'];
  const h = hover !== null ? pts[hover] : null;
  return (
    <div>
      <div className="small muted" style={{ minHeight: 18 }}>
        {h ? (
          <>
            <b>{label(h.ts)}</b> · {names.map((n, i) => `${n} ${fmt(vals[hover!][i])}`).join(' · ')}
            {metric !== 'callouts' && ` · transakcje ${int(h.totals.trades)} · callouty ${int(h.totals.calloutsPosted)}`}
          </>
        ) : (
          <>Najedź na słupek. Suma w okresie: {fmt(vals.reduce((a, [x, y]) => a + x + y, 0))}</>
        )}
      </div>
      <svg viewBox={`0 0 ${W} ${H + 18}`} style={{ width: '100%', height: 'auto', display: 'block' }} onMouseLeave={() => setHover(null)}>
        {signed && <line x1={0} x2={W} y1={zero} y2={zero} stroke="currentColor" opacity={0.2} />}
        {vals.map(([a, b], i) => {
          const x = i * bw + bw * 0.12;
          const w = Math.max(1, bw * 0.76);
          if (signed) {
            const hgt = Math.abs(a) * scale;
            return (
              <g key={i} onMouseEnter={() => setHover(i)}>
                <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
                <rect x={x} y={a >= 0 ? zero - hgt : zero} width={w} height={hgt} fill={a >= 0 ? 'var(--green, #22c55e)' : 'var(--red, #ef4444)'} opacity={hover === i ? 1 : 0.8} />
              </g>
            );
          }
          const ha = a * scale;
          const hb = b * scale;
          return (
            <g key={i} onMouseEnter={() => setHover(i)}>
              <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
              <rect x={x} y={zero - ha} width={w} height={ha} fill="var(--accent, #e3b341)" opacity={hover === i ? 1 : 0.85} />
              <rect x={x} y={zero - ha - hb} width={w} height={hb} fill="var(--cyan, #22d3ee)" opacity={hover === i ? 1 : 0.85} />
            </g>
          );
        })}
        {pts.map((p, i) =>
          i % Math.max(1, Math.ceil(pts.length / 8)) === 0 ? (
            <text key={i} x={i * bw + bw / 2} y={H + 14} fontSize={11} textAnchor="middle" fill="currentColor" opacity={0.55}>
              {label(p.ts)}
            </text>
          ) : null,
        )}
      </svg>
      {!signed && names.length > 1 && (
        <div className="small muted row" style={{ gap: 14 }}>
          <span><span style={{ color: 'var(--accent, #e3b341)' }}>■</span> {names[0]}</span>
          <span><span style={{ color: 'var(--cyan, #22d3ee)' }}>■</span> {names[1]}</span>
        </div>
      )}
    </div>
  );
}
