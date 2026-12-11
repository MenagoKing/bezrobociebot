import { useEffect, useState, type ReactNode } from 'react';
import type { Position, SessionLedger, SessionRecord, SessionStats, Trade } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { DataTable, Empty, ModeBadge, Modal, Panel, SessionStatusBadge } from '../components/ui.tsx';
import { PositionsTable, TradesTable } from '../components/widgets.tsx';
import { fmtDateTime, fmtDuration, fmtUsd, pnlClass } from '../format.ts';
import { useStore } from '../store.ts';
import { chainName } from '../chains.ts';

interface SessionDetail {
  session: SessionRecord;
  stats: SessionStats | null;
  positions: Position[];
  trades: Trade[];
}

type SessionRow = SessionRecord & { ledger?: SessionLedger };

const int = (v: number) => v.toLocaleString('pl-PL');

/**
 * Statystyki sesji — z KSIĘGI (transakcje bota + callouty), bez sald portfeli: przelewy, zasilenia kont i mosty nie
 * są zyskiem ani stratą. Cztery liczby (wolumen, callouty, pozycje, wynik) i rozliczenie: skąd wynik i ile kosztował.
 */
export function StatsGrid({ stats }: { stats: SessionStats }) {
  const l = stats.ledger;
  if (!l) return <StatsHero stats={stats} />;
  return (
    <div className="stats-wrap">
      <StatsHero stats={stats} />
      <Settlement l={l} />
    </div>
  );
}

/** Rozliczenie sesji krok po kroku: handel → koszty → wynik. */
export function Settlement({ l }: { l: SessionLedger }) {
  const callouts = Object.entries(l.calloutsByPlatform)
    .map(([p, c]) => `${p} ${c}`)
    .join(' · ');
  return (
    <div className="ledger-grid">
      <div className="ledger-col">
        <div className="ledger-title">Rozliczenie</div>
        <Line label="Sprzedaże" value={fmtUsd(l.sellsUsd)} sub={`${int(l.sells)} transakcji`} />
        {l.openValueUsd > 0 && <Line label="Wartość otwartych pozycji" value={fmtUsd(l.openValueUsd)} sub={`${l.positionsOpen} poz., wycena teraz`} />}
        <Line label="Zakupy" value={fmtUsd(-l.buysUsd, true)} sub={`${int(l.buys)} transakcji`} />
        <Line label="Handel (przed kosztami)" value={fmtUsd(l.tradingUsd, true)} cls={pnlClass(l.tradingUsd)} strong />
        <Line label="Gas sieci" value={fmtUsd(-l.gasUsd, true)} sub={l.trades ? `śr. ${fmtUsd(l.gasUsd / l.trades)} / transakcję` : ''} />
        {l.rentUsd > 0 && <Line label="Rent kont tokenów" value={fmtUsd(-l.rentUsd, true)} />}
        {(l.calloutBuyUsd > 0 || l.calloutSellUsd > 0) && (
          <Line label="Callouty (zwrot − zakup)" value={fmtUsd(l.calloutNetUsd, true)} sub={`zakup przez platformę ${fmtUsd(l.calloutBuyUsd)} · zwrot ${fmtUsd(l.calloutSellUsd)}`} cls={pnlClass(l.calloutNetUsd)} />
        )}
        <Line label="Wynik sesji" value={fmtUsd(l.resultUsd, true)} cls={pnlClass(l.resultUsd)} strong total />
      </div>
      <div className="ledger-col">
        <div className="ledger-title">Przebieg</div>
        <Line label="Wolumen bota" value={fmtUsd(l.botVolumeUsd)} sub={`zakupy ${fmtUsd(l.buysUsd)} · sprzedaże ${fmtUsd(l.sellsUsd)}`} />
        <Line label="Wolumen calloutów" value={fmtUsd(l.calloutVolumeUsd)} sub={`zakupy przez platformę i sprzedaż po calloucie${l.extraTokensUsd > 0 ? ` · w tym tokeny spoza pozycji ${fmtUsd(l.extraTokensUsd)}` : ""}`} />
        <Line label="Pozycje otwarte w sesji" value={int(l.positionsOpened)} sub={`${int(l.positionsClosed)} zamkniętych · ${l.positionsOpen} otwartych teraz`} />
        <Line label="Callouty opublikowane" value={int(l.calloutsPosted)} sub={callouts || '—'} />
        <Line label="Koszty łącznie" value={fmtUsd(l.costsUsd)} sub="gas + rent + strata na calloutach" />
        <Line label="Czas trwania" value={fmtDuration(l.durationSec)} sub={`${chainName(l.chain)} · ${l.nativeSymbol}`} />
      </div>
    </div>
  );
}

function Line(props: { label: string; value: ReactNode; sub?: string; cls?: string; strong?: boolean; total?: boolean }) {
  return (
    <div className={`ledger-line${props.strong ? ' strong' : ''}${props.total ? ' total' : ''}`}>
      <div>
        <div className="ledger-label">{props.label}</div>
        {props.sub ? <div className="ledger-sub">{props.sub}</div> : null}
      </div>
      <div className={`ledger-value mono ${props.cls ?? ''}`}>{props.value}</div>
    </div>
  );
}

/** Cztery najważniejsze liczby sesji: wolumen, callouty, pozycje, wynik. */
export function StatsHero({ stats }: { stats: SessionStats }) {
  const l = stats.ledger;
  if (!l) {
    return (
      <div className="stats-hero">
        <HeroStat label="Wolumen" value={fmtUsd(stats.totalVolume.usd)} sub="" />
        <HeroStat label="Wynik" value={fmtUsd(stats.totalPnl.usd, true)} sub="" className={pnlClass(stats.totalPnl.usd)} accent />
      </div>
    );
  }
  return (
    <div className="stats-hero">
      <HeroStat label="Wolumen" value={fmtUsd(l.volumeUsd)} sub={`bot ${fmtUsd(l.botVolumeUsd)} · callouty ${fmtUsd(l.calloutVolumeUsd)}`} />
      <HeroStat label="Callouty" value={int(l.calloutsPosted)} sub="opublikowanych" />
      <HeroStat label="Pozycje" value={int(l.positionsOpened)} sub={`otwartych · ${int(l.trades)} transakcji`} />
      <HeroStat label="Wynik sesji" value={fmtUsd(l.resultUsd, true)} sub={`koszty ${fmtUsd(l.costsUsd)} · handel ${fmtUsd(l.tradingUsd, true)}`} className={pnlClass(l.resultUsd)} accent />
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

/** Tabela sesji z rozliczeniem z księgi (używana też w statystykach zaawansowanych). */
export type SessionsTableRow = Pick<SessionRecord, "id" | "tokenSymbol" | "chain" | "startedAt" | "status"> & { ledger?: SessionLedger };

export function SessionsTable({ rows, onOpen }: { rows: SessionsTableRow[]; onOpen: (id: number) => void }) {
  return (
    <DataTable
      rows={rows}
      rowKey={(s) => s.id}
      onRowClick={(s) => onOpen(s.id)}
      empty="Brak sesji"
      initialSort={{ key: 'id', dir: -1 }}
      columns={[
        { key: 'id', label: '#', render: (s) => <span className="mono">{s.id}</span>, sort: (s) => s.id },
        { key: 'token', label: 'Token', render: (s) => <b>{s.tokenSymbol}</b>, sort: (s) => s.tokenSymbol },
        { key: 'chain', label: 'Sieć', render: (s) => chainName(s.chain), sort: (s) => s.chain },
        { key: 'start', label: 'Start', render: (s) => <span className="mono">{fmtDateTime(s.startedAt)}</span>, sort: (s) => s.startedAt },
        { key: 'dur', label: 'Czas', render: (s) => fmtDuration(s.ledger?.durationSec), sort: (s) => s.ledger?.durationSec ?? 0 },
        { key: 'vol', label: 'Wolumen', className: 'num', render: (s) => (s.ledger ? fmtUsd(s.ledger.volumeUsd) : '—'), sort: (s) => s.ledger?.volumeUsd ?? 0 },
        { key: 'call', label: 'Callouty', className: 'num', render: (s) => (s.ledger ? int(s.ledger.calloutsPosted) : '—'), sort: (s) => s.ledger?.calloutsPosted ?? 0 },
        { key: 'pos', label: 'Pozycje', className: 'num', render: (s) => (s.ledger ? int(s.ledger.positionsOpened) : '—'), sort: (s) => s.ledger?.positionsOpened ?? 0 },
        { key: 'costs', label: 'Koszty', className: 'num', render: (s) => (s.ledger ? fmtUsd(s.ledger.costsUsd) : '—'), sort: (s) => s.ledger?.costsUsd ?? 0 },
        {
          key: 'pnl',
          label: 'Wynik',
          className: 'num',
          sort: (s) => s.ledger?.resultUsd ?? 0,
          render: (s) => (s.ledger ? <span className={pnlClass(s.ledger.resultUsd)}>{fmtUsd(s.ledger.resultUsd, true)}</span> : '—'),
        },
        { key: 'status', label: 'Status', render: (s) => <SessionStatusBadge status={s.status} /> },
      ]}
    />
  );
}

export { SessionModal };

export function Statistics() {
  const stats = useStore((s) => s.stats);
  const session = useStore((s) => s.session);
  const historyVersion = useStore((s) => s.historyVersion);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [open, setOpen] = useState<number | null>(null);

  useEffect(() => {
    void api.get<SessionRow[]>('/api/sessions').then(setSessions).catch(() => undefined);
  }, [historyVersion]);

  const finished = sessions.filter((s) => !['running', 'paused', 'stopping'].includes(s.status));

  return (
    <>
      {stats && session ? (
        <Panel
          title={`Bieżąca sesja #${session.id} — ${session.tokenSymbol}`}
          info="Wynik liczony z księgi transakcji bota i calloutów. Przelewy między kontami, zasilenia, mosty i wymiany na USDC nie są zyskiem ani stratą sesji."
          flush
          actions={<a className="btn btn-sm" href={`/api/sessions/${session.id}/export?format=json`}>Eksport raportu</a>}
        >
          <StatsGrid stats={stats} />
        </Panel>
      ) : (
        <Panel title="Bieżąca sesja"><Empty>Brak aktywnej sesji</Empty></Panel>
      )}
      <Panel title={`Zakończone sesje (${finished.length})`} flush>
        <SessionsTable rows={finished} onOpen={setOpen} />
      </Panel>
      {open !== null && <SessionModal id={open} onClose={() => setOpen(null)} />}
    </>
  );
}
