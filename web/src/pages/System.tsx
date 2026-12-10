import { useEffect, useState } from 'react';
import type { ErrorEntry, RecheckResult, UncertainOrder } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { txUrl } from '../chains.ts';
import { ExtLink } from '../components/ExtLink.tsx';
import { SettingsForm, type FieldGroup } from '../components/settings.tsx';
import { ActionButton, Badge, DataTable, Kpi, Panel } from '../components/ui.tsx';
import { fmtAgo, fmtDateTime, fmtDuration, fmtNum, shortAddr } from '../format.ts';
import { toast, useStore } from '../store.ts';
import { EvmChainsPanel } from '../components/EvmChains.tsx';
import type { AccountInfo } from '../../../shared/types.ts';
import { SecretRow } from './Account.tsx';

const SYSTEM_GROUPS: FieldGroup[] = [
  {
    title: 'Częstotliwości',
    fields: [
      { key: 'marketPollMs', label: 'Odświeżanie ceny', type: 'number', unit: 'ms', step: 500, def: 3000 },
      { key: 'candleRefreshSec', label: 'Odświeżanie świec', type: 'number', unit: 's', step: 5, def: 20 },
      { key: 'walletPollSec', label: 'Odświeżanie portfela', type: 'number', unit: 's', step: 5, def: 30 },
      { key: 'equitySnapshotSec', label: 'Migawki kapitału', type: 'number', unit: 's', step: 5, def: 15 },
      {
        key: 'maxConcurrentOrders',
        label: 'Zlecenia naraz (różne portfele)',
        type: 'number',
        step: 1,
        def: 100_000,
        help: 'Domyślnie praktycznie bez limitu. Obniż, jeśli RPC zaczyna zwracać HTTP 429 przy wielu portfelach naraz',
      },
    ],
  },
  {
    title: 'Połączenia',
    fields: [
      { key: 'rpcUrl', label: 'Publiczny RPC Solany', type: 'text', def: 'https://api.mainnet-beta.solana.com', help: 'Prywatny URL (z kluczem API) ustawisz w panelu „Prywatny RPC Solany” poniżej' },
      { key: 'jupiterBaseUrl', label: 'Jupiter Swap API', type: 'text', def: 'https://lite-api.jup.ag/swap/v1' },
    ],
  },
  {
    title: 'Odporność i kopie',
    fields: [
      { key: 'resumeAfterRestart', label: 'Wznawiaj sesję po restarcie', type: 'toggle', def: false, help: 'Wyłączone: sesja wraca jako wstrzymana' },
      { key: 'backupIntervalHours', label: 'Kopia zapasowa co', type: 'number', unit: 'h', step: 1, def: 6, help: '0 = tylko ręcznie' },
      { key: 'backupKeep', label: 'Liczba przechowywanych kopii', type: 'number', step: 1, def: 20 },
    ],
  },
];

/**
 * Transakcje wysłane, ale bez pewnego wyniku (mogły się wykonać). Bot rozstrzyga je sam: anuluje zawieszone (EVM),
 * czeka na wygaśnięcie (Solana) i sprawdza nieudane jeszcze przez 24 h. Tu można sprawdzić od razu.
 */
function UncertainOrdersPanel() {
  const lastErrorId = useStore((s) => s.recentErrors[0]?.id ?? 0);
  const [rows, setRows] = useState<UncertainOrder[]>([]);
  const load = () => void api.get<UncertainOrder[]>('/api/orders/uncertain').then(setRows).catch(() => undefined);
  // każde rozstrzygnięcie zapisuje wpis w monitorze błędów — wtedy odświeżamy; do tego co 30 s
  useEffect(load, [lastErrorId]);
  useEffect(() => {
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, []);
  const recheck = async (o: UncertainOrder) => {
    const r = await api.post<RecheckResult>(`/api/orders/${o.id}/recheck`);
    toast(r.message, r.result === 'unknown' ? 'warn' : 'ok', 8000);
    load();
  };
  const now = Date.now();
  return (
    <Panel title={`Niepewne transakcje (${rows.length})`} flush actions={<ActionButton className="btn-sm" onClick={load}>Odśwież</ActionButton>}>
      <DataTable
        rows={rows}
        rowKey={(o) => o.id}
        maxHeight={320}
        empty="Brak — każda wysłana transakcja ma pewny wynik"
        columns={[
          { key: 'at', label: 'Czas', render: (o) => <span className="mono">{fmtDateTime(o.updatedAt)}</span>, sort: (o) => o.updatedAt },
          {
            key: 'order',
            label: 'Zlecenie',
            render: (o) => (
              <span>
                #{o.id} {o.side === 'buy' ? 'kupno' : 'sprzedaż'} {o.tokenSymbol}
                {o.walletId ? <span className="muted small"> · portfel #{o.walletId}</span> : null}
              </span>
            ),
          },
          {
            key: 'tx',
            label: 'Transakcja',
            render: (o) =>
              o.txSignature ? (
                <ExtLink href={txUrl(o.chain, o.txSignature)} className="mono">
                  {shortAddr(o.txSignature, 5)}
                </ExtLink>
              ) : (
                '—'
              ),
          },
          {
            key: 'state',
            label: 'Stan',
            render: (o) =>
              o.reconciling ? (
                <Badge tone="amber" dot pulse>uzgadniam z siecią</Badge>
              ) : o.recheckUntil && o.recheckUntil > now ? (
                <Badge tone="amber">bot sprawdza (do {fmtDateTime(o.recheckUntil)})</Badge>
              ) : (
                <Badge tone="red">sprawdź ręcznie</Badge>
              ),
          },
          { key: 'msg', label: 'Opis', className: 'wrap', render: (o) => <span className="small">{o.error}</span> },
          {
            key: 'act',
            label: '',
            render: (o) =>
              o.reconciling ? null : (
                <ActionButton className="btn-sm" onClick={() => recheck(o)}>
                  Sprawdź ponownie
                </ActionButton>
              ),
          },
        ]}
      />
      <div className="panel-body small muted">
        Transakcja wysłana, ale bez potwierdzenia, mogła się wykonać. Na sieciach EVM bot sam ją anuluje transakcją zastępczą (0 waluty do siebie z tym samym
        nonce, koszt jednej opłaty za gaz), a na Solanie czeka, aż wygaśnie. Jeśli to się nie uda, sprawdza ją co 5 min przez 24 h. Wykonaną po czasie
        transakcję bot księguje sam — także po zakończeniu sesji (wtedy tokeny trzeba sprzedać ręcznie).
      </div>
    </Panel>
  );
}

/** Ustawienia → Monitoring: stan procesu, błędy i kopie zapasowe. */
export function SystemMonitoring() {
  const health = useStore((s) => s.health);
  const recent = useStore((s) => s.recentErrors);
  const [errors, setErrors] = useState<ErrorEntry[]>([]);
  const [backups, setBackups] = useState<{ file: string; sizeMb: number; createdAt: number }[]>([]);
  const loadErrors = () => void api.get<ErrorEntry[]>('/api/system/errors').then(setErrors).catch(() => undefined);
  const loadBackups = () => void api.get<typeof backups>('/api/system/backups').then(setBackups).catch(() => undefined);
  useEffect(loadErrors, [recent.length]);
  useEffect(loadBackups, []);

  const feed = health?.feed;
  return (
    <>
      <div className="kpis">
        <Kpi label="Czas pracy" value={fmtDuration(health?.uptimeSec)} />
        <Kpi label="CPU procesu" value={`${fmtNum(health?.cpuPct, 1)}%`} sub={health?.loadAvg.some((v) => v > 0) ? `load ${health.loadAvg.map((v) => v.toFixed(2)).join(' / ')}` : undefined} />
        <Kpi label="Pamięć (RSS)" value={`${fmtNum(health?.rssMb, 0)} MB`} sub={`heap ${fmtNum(health?.heapUsedMb, 0)} MB · system ${fmtNum(health?.systemMemUsedPct, 0)}%`} />
        <Kpi label="Opóźnienie pętli" value={`${fmtNum(health?.eventLoopLagMs, 1)} ms`} />
        <Kpi label="Kolejka zleceń" value={health?.queueLength ?? 0} sub={`klienci panelu: ${health?.sseClients ?? 0}`} />
        <Kpi label="Baza danych" value={`${fmtNum(health?.dbSizeMb, 2)} MB`} sub={`kopia: ${fmtAgo(health?.lastBackupAt)}`} />
        <Kpi
          label="Feed rynkowy"
          value={<Badge tone={feed?.status === 'ok' ? 'green' : feed?.status === 'idle' ? 'gray' : feed?.status === 'degraded' ? 'amber' : 'red'} dot>{feed?.status ?? '—'}</Badge>}
          sub={feed?.lastError ?? (feed?.lastTickAt ? `tick ${fmtAgo(feed.lastTickAt)}` : '')}
        />
      </div>
      <UncertainOrdersPanel />
      <Panel
        title={`Monitor błędów (${health?.unacknowledgedErrors ?? 0} nowych)`}
        flush
        actions={
          <>
            <ActionButton className="btn-sm" onClick={loadErrors}>Odśwież</ActionButton>
            <ActionButton className="btn-sm btn-primary" onClick={() => api.post('/api/system/errors/ack').then(loadErrors)} success="Oznaczono jako przejrzane">Oznacz jako przejrzane</ActionButton>
          </>
        }
      >
        <DataTable
          rows={errors}
          rowKey={(e) => e.id}
          maxHeight={420}
          empty="Brak zarejestrowanych błędów"
          columns={[
            { key: 'ts', label: 'Czas', render: (e) => <span className="mono">{fmtDateTime(e.ts)}</span>, sort: (e) => e.ts },
            { key: 'level', label: 'Poziom', render: (e) => <Badge tone={e.level === 'error' ? 'red' : 'amber'}>{e.level}</Badge>, sort: (e) => e.level },
            { key: 'src', label: 'Moduł', render: (e) => <span className="mono small">{e.source}</span>, sort: (e) => e.source },
            { key: 'msg', label: 'Komunikat', className: 'wrap', render: (e) => <span className={e.acknowledged ? 'muted' : ''}>{e.message}</span> },
          ]}
        />
      </Panel>
      <Panel
        title="Kopie zapasowe bazy"
        flush
        actions={<ActionButton className="btn-sm btn-primary" onClick={() => api.post('/api/system/backup').then(loadBackups)} success="Kopia utworzona">Utwórz kopię teraz</ActionButton>}
      >
        <DataTable
          rows={backups}
          rowKey={(b) => b.file}
          maxHeight={260}
          empty="Brak kopii"
          columns={[
            { key: 'file', label: 'Plik', render: (b) => <span className="mono small">{b.file}</span> },
            { key: 'size', label: 'Rozmiar', className: 'num', render: (b) => `${b.sizeMb.toFixed(2)} MB` },
            { key: 'at', label: 'Utworzono', render: (b) => fmtDateTime(b.createdAt) },
          ]}
        />
        <div className="panel-body small muted">Kopie trafiają do data/backups. Klucz główny (data/master.key lub MASTER_KEY) przechowuj osobno — bez niego zaszyfrowanych sekretów nie da się odczytać.</div>
      </Panel>
    </>
  );
}

/** Ustawienia → Sieci i połączenia: sieci EVM, RPC, częstotliwości odświeżania i kopie. */
/** Prywatny RPC Solany (zaszyfrowany sekret) — przeniesiony tu z zakładki Konta. */
function PrivateRpcPanel() {
  const [account, setAccount] = useState<AccountInfo | null>(null);
  useEffect(() => {
    void api.get<AccountInfo>('/api/account').then(setAccount).catch(() => undefined);
  }, []);
  const rpc = account?.secrets.find((s) => s.name === 'rpc_url');
  return (
    <Panel title="Prywatny RPC Solany (zaszyfrowany)" info={<>Adres jest szyfrowany kluczem głównym (MASTER_KEY lub data/master.key), który nie jest zapisany w bazie. Darmowy prywatny RPC dają np. Helius, QuickNode i Triton.</>}>
      {rpc ? <SecretRow name="rpc_url" info={rpc} onChange={setAccount} /> : <div className="muted">Ładowanie…</div>}
          </Panel>
  );
}

/** Klucz API LI.FI (zaszyfrowany sekret) — bez niego LI.FI pozwala tylko na 200 wycen na 2 h z jednego IP. */
function LifiKeyPanel() {
  const [account, setAccount] = useState<AccountInfo | null>(null);
  useEffect(() => {
    void api.get<AccountInfo>('/api/account').then(setAccount).catch(() => undefined);
  }, []);
  const key = account?.secrets.find((s) => s.name === 'lifi_api_key');
  return (
    <Panel title="Klucz API LI.FI (zaszyfrowany)" info={<>Bez klucza LI.FI pozwala na 200 wycen swapów na 2 h z jednego IP — sesja na sieci EVM zużywa to w kilka minut i sprzedaże zaczynają odpadać (HTTP 429). Z kluczem: 100 zapytań na minutę.
        Klucz założysz za darmo na portal.li.fi. Wklej go tutaj — nie w pole „Adres API LI.FI” w sieciach EVM niżej.</>}>
      {key ? <SecretRow name="lifi_api_key" info={key} onChange={setAccount} /> : <div className="muted">Ładowanie…</div>}
          </Panel>
  );
}

/** Klucz API Jupiter (zaszyfrowany sekret) — bez niego limit to 0,5 zapytania/s, a każda transakcja potrzebuje dwóch. */
function JupiterKeyPanel() {
  const [account, setAccount] = useState<AccountInfo | null>(null);
  useEffect(() => {
    void api.get<AccountInfo>('/api/account').then(setAccount).catch(() => undefined);
  }, []);
  const key = account?.secrets.find((s) => s.name === 'jupiter_api_key');
  return (
    <Panel title="Klucz API Jupiter (zaszyfrowany)" info={<>Bez klucza Jupiter pozwala na 0,5 zapytania na sekundę, a każda transakcja na Solanie potrzebuje dwóch. Z kluczem z portal.jup.ag limit wynika z planu (darmowy: 1/s) i bot sam łączy się z api.jup.ag.</>}>
      {key ? <SecretRow name="jupiter_api_key" info={key} onChange={setAccount} /> : <div className="muted">Ładowanie…</div>}
          </Panel>
  );
}

export function SystemConnections() {
  return (
    <>
      <SettingsForm section="system" title="Połączenia, odświeżanie i kopie zapasowe" groups={SYSTEM_GROUPS} tabbed />
      <PrivateRpcPanel />
      <JupiterKeyPanel />
      <LifiKeyPanel />
      <EvmChainsPanel />
    </>
  );
}
