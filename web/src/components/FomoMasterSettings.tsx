import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { toast } from '../store.ts';
import { ActionButton, ConfirmModal, DataTable, Panel, type Column } from './ui.tsx';

// Ustawienia → Callouty: portfel główny (master) cash FOMO. „Zbierz” — całe USDC z portfeli Solany kont FOMO na
// portfel główny; „Rozdziel” — po równo na każde konto. Znacznik: czy suma wystarczy, żeby każde konto miało USDC
// na callout (dolna kwota zakupu FOMO + zapas na opłaty). Serwer: services/fomoMaster.ts.

interface Row {
  id: number;
  label: string;
  address: string;
  usdc: number | null;
}
interface Status {
  master: { address: string; sol: number | null; usdc: number | null } | null;
  wallets: Row[];
  totalUsdc: number;
  perWalletUsdc: number;
  requiredPerWalletUsdc: number;
  short: boolean;
  shortfallUsdc: number;
  busy: string | null;
}
interface OpResult {
  done: { label: string; usdc: number; signature: string }[];
  skipped: { label: string; reason: string }[];
  failed: { label: string; error: string }[];
  message: string;
}

const usd = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `$${v.toFixed(2)}`);

const COLUMNS: Column<Row>[] = [
  { key: 'label', label: 'Konto FOMO', render: (r) => r.label, sort: (r) => r.label.toLowerCase() },
  { key: 'address', label: 'Portfel Solany', render: (r) => <span className="mono small">{`${r.address.slice(0, 4)}…${r.address.slice(-4)}`}</span> },
  { key: 'usdc', label: 'Cash (USDC)', render: (r) => <span className="mono">{usd(r.usdc)}</span>, sort: (r) => r.usdc ?? -1, className: 'num' },
];

export function FomoMasterSettings() {
  const [st, setSt] = useState<Status | null>(null);
  const [ask, setAsk] = useState<'collect' | 'distribute' | null>(null);
  const [last, setLast] = useState<OpResult | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  const load = async () => {
    try {
      setSt(await api.get<Status>('/api/fomo-master'));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const op = async (kind: 'collect' | 'distribute') => {
    const r = await api.post<OpResult>(`/api/fomo-master/${kind}`);
    setLast(r);
    toast(r.message, r.failed.length ? 'error' : 'ok', 8000);
    await load();
  };

  if (!st) return <div className="muted">Wczytuję…</div>;
  const n = st.wallets.length;
  const masterUsdc = st.master?.usdc ?? 0;
  const eachFromMaster = n ? Math.floor((masterUsdc / n) * 100) / 100 : 0;

  return (
    <Panel
      title="FOMO — portfel główny (cash)"
      info={
        <>
          „Zbierz” przelewa całe USDC (cash) ze wszystkich portfeli Solany kont FOMO na portfel główny. „Rozdziel” wysyła z portfela głównego po równo na każde konto. Opłaty sieci i założenie kont USDC płaci portfel główny — musi mieć trochę SOL (ok. 0,002 SOL na każde konto bez konta USDC + grosze na opłaty).
        </>
      }
      actions={
        <button className="btn btn-sm" onClick={() => void load()}>
          Odśwież
        </button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {!st.master ? (
          <div className="row" style={{ gap: 10 }}>
            <ActionButton
              className="btn-primary"
              onClick={async () => {
                await api.post('/api/fomo-master/generate');
                await load();
              }}
              success="Utworzono portfel główny"
            >
              Wygeneruj portfel główny
            </ActionButton>
            <span className="small muted">Nowy portfel Solany; klucz jest zapisany zaszyfrowany, tak jak klucze kont.</span>
          </div>
        ) : (
          <div className="panel" style={{ padding: '12px 14px', margin: 0 }}>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <b>Portfel główny</b>
              <span className="mono small">{st.master.address}</span>
              <button
                className="btn btn-sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(st.master!.address);
                  toast('Skopiowano adres', 'ok');
                }}
              >
                Kopiuj
              </button>
              <ActionButton className="btn-sm" onClick={async () => setSecret((await api.post<{ secret: string }>('/api/fomo-master/reveal')).secret)}>
                Pokaż klucz
              </ActionButton>
            </div>
            <div className="small" style={{ marginTop: 6 }}>
              USDC: <b className="mono">{usd(st.master.usdc)}</b> · SOL na opłaty: <b className="mono">{st.master.sol === null ? '—' : st.master.sol.toFixed(4)}</b>
              {st.master.sol !== null && st.master.sol < 0.005 && <span className="warn-text"> — doładuj portfel główny SOL-em, inaczej przelewy nie przejdą</span>}
            </div>
            {secret && (
              <div className="small" style={{ marginTop: 6 }}>
                <span className="warn-text">Klucz prywatny (nie udostępniaj): </span>
                <span className="mono" style={{ wordBreak: 'break-all' }}>{secret}</span>{' '}
                <button className="btn btn-sm" onClick={() => setSecret(null)}>
                  Ukryj
                </button>
              </div>
            )}
          </div>
        )}

        {/* znacznik: czy suma wystarczy na callout na każdym koncie */}
        {n > 0 && (
          <div
            className="panel"
            style={{ padding: '10px 14px', margin: 0, borderColor: st.short ? 'var(--red, #e5484d)' : 'var(--green, #30a46c)' }}
            role="status"
          >
            {st.short ? (
              <span className="warn-text">
                ⚠ Suma za niska: ${st.totalUsdc.toFixed(2)} USDC na {n} kont to {usd(st.perWalletUsdc)} na konto, a callout potrzebuje {usd(st.requiredPerWalletUsdc)}. Brakuje {usd(st.shortfallUsdc)} — dosyp USDC na portfel główny.
              </span>
            ) : (
              <span>
                ✓ Suma wystarczy: ${st.totalUsdc.toFixed(2)} USDC na {n} kont to {usd(st.perWalletUsdc)} na konto (potrzeba {usd(st.requiredPerWalletUsdc)}).
              </span>
            )}
          </div>
        )}

        {st.master && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn" disabled={!!st.busy || n === 0} onClick={() => setAsk('collect')}>
              Zbierz na portfel główny
            </button>
            <button className="btn btn-primary" disabled={!!st.busy || n === 0 || masterUsdc < 0.01 * n} onClick={() => setAsk('distribute')}>
              Rozdziel po równo{eachFromMaster > 0 ? ` (po ${usd(eachFromMaster)})` : ''}
            </button>
            {st.busy && <span className="small muted">trwa: {st.busy}…</span>}
          </div>
        )}

        <DataTable rows={st.wallets} columns={COLUMNS} rowKey={(r) => r.id} empty="Brak portfeli Solany kont FOMO (Konta → FOMO)." maxHeight={320} />

        {last && (
          <div className="small">
            <b>{last.message}</b>
            {last.failed.map((f) => (
              <div key={f.label} className="warn-text">
                {f.label}: {f.error}
              </div>
            ))}
          </div>
        )}
      </div>

      {ask && (
        <ConfirmModal
          title={ask === 'collect' ? 'Zebrać USDC na portfel główny?' : 'Rozdzielić USDC po równo?'}
          confirmLabel={ask === 'collect' ? 'Zbierz' : 'Rozdziel'}
          onConfirm={() => op(ask)}
          onClose={() => setAsk(null)}
        >
          {ask === 'collect' ? (
            <p>Całe USDC (cash) z {n} portfeli FOMO trafi na portfel główny. Do czasu rozdzielenia konta nie będą miały cash na callouty.</p>
          ) : (
            <>
              <p>
                Z portfela głównego pójdzie po {usd(eachFromMaster)} USDC na każde z {n} kont FOMO (razem {usd(eachFromMaster * n)}).
              </p>
              {eachFromMaster < st.requiredPerWalletUsdc && (
                <p className="warn-text">
                  ⚠ To mniej niż {usd(st.requiredPerWalletUsdc)} potrzebne na callout — konta z samym tym przelewem nie kupią pozycji pod Thesis.
                </p>
              )}
            </>
          )}
        </ConfirmModal>
      )}
    </Panel>
  );
}
