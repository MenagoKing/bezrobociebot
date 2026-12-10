import { useEffect, useState } from 'react';
import type { EquityPoint, Position, SessionRecord, SessionStats, Trade } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { EquityChart } from '../components/charts.tsx';
import { DataTable, Empty, ModeBadge, Modal, Panel, SessionStatusBadge, Stat, Tabs } from '../components/ui.tsx';
import { PositionsTable, TradesTable } from '../components/widgets.tsx';
import { fmtDateTime, fmtDuration, fmtPct, fmtSol, fmtUsd, pnlClass } from '../format.ts';
import { useStore } from '../store.ts';
import { chainName } from '../chains.ts';

interface SessionDetail {
  session: SessionRecord;
  stats: SessionStats | null;
  positions: Position[];
  trades: Trade[];
  equity: EquityPoint[];
}

type StatItem = [string, { value: string; sub: string }, string?];
type DetailTab = 'result' | 'trades' | 'costs';

/**
 * Statystyki sesji: na górze cztery najważniejsze liczby (wydane, transakcje, wolumen, PNL), pod nimi zakładki
 * ze szczegółami (kapitał i wynik, transakcje, koszty i jakość wykonania).
 */
export function StatsGrid({ stats }: { stats: SessionStats }) {
  const [tab, setTab] = useState<DetailTab>('result');
  const sym = stats.nativeSymbol ?? 'SOL';
  const m = (v: { sol: number; usd: number }, signed = false) => ({ value: fmtUsd(v.usd, signed), sub: fmtSol(v.sol, signed, sym) });

  const details: Record<DetailTab, StatItem[]> = {
    result: [
      ['Kapitał początkowy', m(stats.startCapital)],
      ['Kapitał aktualny', m(stats.currentCapital)],
      ['Zrealizowany PNL', m(stats.realizedPnl, true), pnlClass(stats.realizedPnl.usd)],
      ['Niezrealizowany PNL', m(stats.unrealizedPnl, true), pnlClass(stats.unrealizedPnl.usd)],
      ['Saldo dostępne', m(stats.balance)],
      ['Wartość pozycji', m(stats.positionsValue)],
      ['Pozycje z zyskiem / stratą', { value: `${stats.wins} / ${stats.losses}`, sub: `${stats.openPositions} otwartych` }],
      ['Czas trwania sesji', { value: fmtDuration(stats.durationSec), sub: `${sym}/USD ${stats.solUsd.toFixed(2)}` }],
    ],
    trades: [
      ['Liczba zakupów', { value: String(stats.buys), sub: '' }],
      ['Liczba sprzedaży', { value: String(stats.sells), sub: `${stats.openPositions} otwartych poz.` }],
      ...(stats.sellVolume ? [['Uzyskane ze sprzedaży', m(stats.sellVolume)] as StatItem] : []),
      ['Średnia wartość transakcji', m(stats.avgTrade)],
    ],
    costs: [
      ['Koszty łącznie', m(stats.totalCosts)],
      ['Opłaty sieci', m(stats.networkFees)],
      ...(sym === 'SOL' ? [['Rent kont tokenów', m(stats.rent)] as StatItem] : []),
      ['Prowizje platformy', m(stats.platformFees)],
      ...execItems(stats),
    ],
  };

  return (
    <div className="stats-wrap">
      <StatsHero stats={stats} />
      <Tabs<DetailTab>
        tabs={[
          ['result', 'Kapitał i wynik'],
          ['trades', 'Transakcje'],
          ['costs', 'Koszty i wykonanie'],
        ]}
        value={tab}
        onChange={setTab}
      />
      <div className="stat-list">
        {details[tab].map(([label, v, cls]) => (
          <Stat key={label} label={label} value={v.value} sub={v.sub} className={cls} />
        ))}
      </div>
    </div>
  );
}

/** Cztery najważniejsze liczby sesji: wydane, transakcje, wolumen, PNL. */
export function StatsHero({ stats }: { stats: SessionStats }) {
  const sym = stats.nativeSymbol ?? 'SOL';
  const txCount = stats.buys + stats.sells;
  return (
    <div className="stats-hero">
      <HeroStat label="Wydane" value={stats.buyVolume ? fmtUsd(stats.buyVolume.usd) : '—'} sub={stats.buyVolume ? `na zakupy · ${fmtSol(stats.buyVolume.sol, false, sym)}` : 'na zakupy'} />
      <HeroStat label="Transakcje" value={txCount.toLocaleString('pl-PL')} sub={`${stats.buys} kupna · ${stats.sells} sprzedaży`} />
      <HeroStat label="Wolumen" value={fmtUsd(stats.totalVolume.usd)} sub={fmtSol(stats.totalVolume.sol, false, sym)} />
      <HeroStat
        label="PNL"
        value={fmtUsd(stats.totalPnl.usd, true)}
        sub={`${fmtPct(stats.pnlPct)} · ${fmtSol(stats.totalPnl.sol, true, sym)}${stats.balanceKnown === false ? ' · szacunek' : ''}`}
        className={pnlClass(stats.totalPnl.usd)}
        accent
      />
    </div>
  );
}

function HeroStat(props: { label: string; value: string; sub: string; className?: string; accent?: boolean }) {
  return (
    <div className={`stats-hero-item${props.accent ? ' accent' : ''}`}>
      <div className="stats-hero-label">{props.label}</div>
      <div className={`stats-hero-value ${props.className ?? ''}`}>{props.value}</div>
      <div className="stats-hero-sub">{props.sub}</div>
    </div>
  );
}

function SessionModal({ id, onClose }: { id: number; onClose: () => void }) {
  const [d, setD] = useState<SessionDetail | null>(null);
  useEffect(() => {
    void api.get<SessionDetail>(`/api/sessions/${id}`).then(setD).catch(() => undefined);
  }, [id]);
  return (
    <Modal
      title={d ? `Sesja #${id} — ${d.session.tokenSymbol}` : `Sesja #${id}`}
      onClose={onClose}
      wide
      footer={
        <>
          <a className="btn" href={`/api/sessions/${id}/export?format=csv`}>Transakcje CSV</a>
          <a className="btn btn-primary" href={`/api/sessions/${id}/export?format=json`}>Raport JSON</a>
        </>
      }
    >
      {!d ? (
        <div className="muted">Ładowanie…</div>
      ) : (
        <>
          <div className="row">
            <ModeBadge mode={d.session.mode} />
            <SessionStatusBadge status={d.session.status} />
            <span className="muted small">
              {chainName(d.session.chain)} · {fmtDateTime(d.session.startedAt)} → {fmtDateTime(d.session.endedAt)} · {d.session.tokenName}
            </span>
          </div>
          {d.stats && <StatsGrid stats={d.stats} />}
          <Panel title="Historia zmian kapitału (USD)" flush>
            {d.equity.length > 1 ? <EquityChart points={d.equity} height={220} /> : <Empty>Za mało punktów</Empty>}
          </Panel>
          <Panel title="Pozycje" flush>
            <PositionsTable positions={d.positions} symbol={d.session.nativeSymbol} />
          </Panel>
          <Panel title="Transakcje" flush>
            <TradesTable trades={d.trades} maxHeight={300} />
          </Panel>
        </>
      )}
    </Modal>
  );
}

export function Statistics() {
  const stats = useStore((s) => s.stats);
  const session = useStore((s) => s.session);
  const historyVersion = useStore((s) => s.historyVersion);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [equity, setEquity] = useState<EquityPoint[]>([]);
  const [open, setOpen] = useState<number | null>(null);

  useEffect(() => {
    void api.get<SessionRecord[]>('/api/sessions').then(setSessions).catch(() => undefined);
  }, [historyVersion]);

  useEffect(() => {
    if (!session) return setEquity([]);
    const load = () => void api.get<SessionDetail>(`/api/sessions/${session.id}`).then((d) => setEquity(d.equity)).catch(() => undefined);
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [session?.id]);

  const finished = sessions.filter((s) => !['running', 'paused', 'stopping'].includes(s.status));

  return (
    <>
      {stats && session ? (
        <>
          <Panel title={`Bieżąca sesja #${session.id} — ${session.tokenSymbol}`} flush actions={<a className="btn btn-sm" href={`/api/sessions/${session.id}/export?format=json`}>Eksport raportu</a>}>
            <StatsGrid stats={stats} />
          </Panel>
          <Panel title="Historia zmian kapitału (USD)" flush>
            {equity.length > 1 ? <EquityChart points={equity} /> : <Empty>Wykres pojawi się po kilku migawkach kapitału</Empty>}
          </Panel>
        </>
      ) : (
        <Panel title="Bieżąca sesja"><Empty>Brak aktywnej sesji</Empty></Panel>
      )}
      <Panel title={`Zakończone sesje (${finished.length})`} flush>
        <DataTable
          rows={finished}
          rowKey={(s) => s.id}
          onRowClick={(s) => setOpen(s.id)}
          empty="Brak zakończonych sesji"
          initialSort={{ key: 'id', dir: -1 }}
          columns={[
            { key: 'id', label: '#', render: (s) => <span className="mono">{s.id}</span>, sort: (s) => s.id },
            { key: 'token', label: 'Token', render: (s) => <b>{s.tokenSymbol}</b>, sort: (s) => s.tokenSymbol },
            { key: 'chain', label: 'Sieć', render: (s) => chainName(s.chain), sort: (s) => s.chain },
            { key: 'mode', label: 'Tryb', render: (s) => <ModeBadge mode={s.mode} /> },
            { key: 'start', label: 'Start', render: (s) => <span className="mono">{fmtDateTime(s.startedAt)}</span>, sort: (s) => s.startedAt },
            { key: 'dur', label: 'Czas', render: (s) => fmtDuration(s.summary?.durationSec), sort: (s) => s.summary?.durationSec ?? 0 },
            { key: 'trades', label: 'Transakcje', className: 'num', render: (s) => (s.summary ? s.summary.buys + s.summary.sells : '—') },
            { key: 'start$', label: 'Kapitał pocz.', className: 'num', render: (s) => fmtUsd(s.startCapitalUsd) },
            {
              key: 'pnl',
              label: 'Wynik',
              className: 'num',
              sort: (s) => s.summary?.totalPnl.usd ?? 0,
              render: (s) => (s.summary ? <span className={pnlClass(s.summary.totalPnl.usd)}>{fmtUsd(s.summary.totalPnl.usd, true)} ({fmtPct(s.summary.pnlPct)})</span> : '—'),
            },
            { key: 'costs', label: 'Koszty', className: 'num', render: (s) => (s.summary ? fmtUsd(s.summary.totalCosts.usd) : '—') },
            { key: 'status', label: 'Status', render: (s) => <SessionStatusBadge status={s.status} /> },
          ]}
        />
      </Panel>
      {open !== null && <SessionModal id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

/** Koszt obrotu: średni wynik pozycji oraz pomiar wycena Jupitera → wykonanie (transakcje live od wersji z pomiarem). */
function execItems(stats: SessionStats): StatItem[] {
  const e = stats.execution;
  if (!e) return [];
  const pct = (v: number | null, d = 2) => (v === null ? '—' : `${v.toFixed(d)}%`);
  const out: StatItem[] = [];
  if (e.avgRoundTripPct !== null) out.push(['Śr. wynik obrotu', { value: pct(e.avgRoundTripPct), sub: 'kupno + sprzedaż, na pozycję' }, pnlClass(e.avgRoundTripPct)]);
  if (e.measured === 0) return out;
  out.push(
    ['Gorzej niż wycena', { value: pct(e.avgSlipPct), sub: `razem ${fmtUsd(-e.slipCost.usd, true)} · poślizg max ${e.slippageBps !== null ? e.slippageBps / 100 : '—'}%` }, pnlClass(-(e.avgSlipPct ?? 0))],
    ['Opłata puli', { value: e.avgFeePct === null ? 'brak danych' : pct(e.avgFeePct), sub: e.avgFeePct === null ? 'Jupiter nie podaje opłaty tej puli' : 'z wyceny Jupitera, na transakcję' }],
    ['Wpływ na cenę', { value: pct(e.avgImpactPct, 3), sub: `wycena → wykonanie ${e.avgQuoteToFillMs === null ? '—' : (e.avgQuoteToFillMs / 1000).toFixed(1) + ' s'} · ${e.measured} transakcji` }],
  );
  return out;
}
