import { useEffect, useState } from 'react';
import type { FomoMasterChain, FomoMasterOpResult, FomoMasterStatus, FomoMasterWalletRow } from '../../../shared/fomoMaster.ts';
import { api } from '../api.ts';
import { toast } from '../store.ts';
import { ActionButton, ConfirmModal, DataTable, Panel, type Column } from './ui.tsx';

// Ustawienia → Callouty: portfele główne (master) kont FOMO — jeden mechanizm dla obu sieci:
//  - Solana: zbiera i rozdziela USDC (cash FOMO) oraz SOL (serwer: services/fomoMaster.ts);
//  - BNB Chain: zbiera i rozdziela USDC (BEP-20) oraz BNB (serwer: services/fomoMasterBnb.ts).
// Znacznik: czy suma (USDC + waluta sieci ponad zapasy, w USD) wystarczy, żeby każde konto miało środki na callout.

const META: Record<FomoMasterChain, { title: string; walletCol: string; info: string; feeNote: string; empty: string }> = {
  sol: {
    title: 'FOMO — portfel główny Solana (USDC + SOL)',
    walletCol: 'Portfel Solany',
    info: 'Cash konta FOMO to USDC na jego portfelu Solany, a SOL z tego portfela bot zamienia na USDC pod zakup. „Zbierz” przelewa USDC i SOL ze wszystkich portfeli Solany kont FOMO na portfel główny; „Rozdziel” wysyła z niego po równo na każde konto.',
    feeNote: 'Opłaty i założenie kont USDC (ok. 0,002 SOL na konto bez konta USDC) płaci portfel główny.',
    empty: 'Brak portfeli Solany kont FOMO (Konta → FOMO).',
  },
  bnb: {
    title: 'FOMO — portfel główny BNB (USDC + BNB)',
    walletCol: 'Portfel BNB',
    info: 'Z BNB na portfelu BNB konta bot dosyła cash FOMO (most BNB → USDC) i płaci gaz przy sprzedaży tokenów spod calloutów; na tym portfelu leży też USDC na BNB Chain. „Zbierz” przelewa USDC i BNB ze wszystkich portfeli BNB kont FOMO na portfel główny; „Rozdziel” wysyła z niego po równo na każde konto.',
    feeNote: 'Przy zbieraniu gaz płaci konto, przy rozdzielaniu — portfel główny.',
    empty: 'Brak portfeli BNB kont FOMO (Konta → FOMO).',
  },
};

const money = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `$${v.toFixed(2)}`);

export function FomoMasterPanel({ chain }: { chain: FomoMasterChain }) {
  const meta = META[chain];
  const base = `/api/fomo-master/${chain}`;
  const [st, setSt] = useState<FomoMasterStatus | null>(null);
  const [ask, setAsk] = useState<'collect' | 'distribute' | null>(null);
  const [last, setLast] = useState<FomoMasterOpResult | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  const load = async () => {
    try {
      setSt(await api.get<FomoMasterStatus>(base));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  useEffect(() => {
    void load();
  }, [base]);
  const op = async (kind: 'collect' | 'distribute') => {
    const r = await api.post<FomoMasterOpResult>(`${base}/${kind}`);
    setLast(r);
    toast(r.message, r.failed.length ? 'error' : 'ok', 8000);
    await load();
  };

  if (!st) return <div className="muted">Wczytuję…</div>;
  const sym = st.nativeSymbol;
  const digits = sym === 'SOL' ? 4 : 5;
  const nat = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v.toFixed(digits)} ${sym}`);
  const n = st.wallets.length;
  // podgląd podziału (serwer odejmuje jeszcze opłaty i zapas portfela głównego)
  const usdcEach = n && st.master?.usdc ? Math.floor((st.master.usdc / n) * 100) / 100 : 0;
  const natEach = n && st.master?.native ? Math.max(0, (st.master.native - (sym === 'SOL' ? 0.01 : 0.0005)) / n) : 0;
  const canSplit = usdcEach >= 0.01 || natEach > 0;
  const columns: Column<FomoMasterWalletRow>[] = [
    { key: 'label', label: 'Konto FOMO', render: (r) => r.label, sort: (r) => r.label.toLowerCase() },
    { key: 'address', label: meta.walletCol, render: (r) => <span className="mono small">{`${r.address.slice(0, 6)}…${r.address.slice(-4)}`}</span> },
    { key: 'usdc', label: 'USDC', render: (r) => <span className="mono">{money(r.usdc)}</span>, sort: (r) => r.usdc ?? -1, className: 'num' },
    { key: 'native', label: sym, render: (r) => <span className="mono">{nat(r.native)}</span>, sort: (r) => r.native ?? -1, className: 'num' },
  ];

  return (
    <Panel
      title={meta.title}
      info={
        <>
          {meta.info} Na każdym koncie zostaje {nat(st.keepNative)} na opłaty. {meta.feeNote}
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
                await api.post(`${base}/generate`);
                await load();
              }}
              success="Utworzono portfel główny"
            >
              Wygeneruj portfel główny
            </ActionButton>
            <span className="small muted">Nowy portfel; klucz jest zapisany zaszyfrowany, tak jak klucze kont.</span>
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
              <ActionButton className="btn-sm" onClick={async () => setSecret((await api.post<{ secret: string }>(`${base}/reveal`)).secret)}>
                Pokaż klucz
              </ActionButton>
            </div>
            <div className="small" style={{ marginTop: 6 }}>
              USDC: <b className="mono">{money(st.master.usdc)}</b> · {sym}: <b className="mono">{nat(st.master.native)}</b>
              {st.master.native !== null && st.master.native < (sym === 'SOL' ? 0.005 : 0.001) && <span className="warn-text"> — doładuj portfel główny {sym}, inaczej przelewy nie przejdą</span>}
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
          <div className="panel" style={{ padding: '10px 14px', margin: 0, borderColor: st.short ? 'var(--red, #e5484d)' : 'var(--green, #30a46c)' }} role="status">
            <span className={st.short ? 'warn-text' : undefined}>
              {st.short ? '⚠ Suma za niska: ' : '✓ Suma wystarczy: '}
              {money(st.totalUsdc)} USDC + {nat(st.totalNative)}
              {st.nativeUsd > 0 ? '' : ' (nie znam kursu — liczę samo USDC)'} = {money(st.totalUsd)} do podziału na {n} kont, czyli {money(st.perWalletUsd)} na konto. Callout potrzebuje {money(st.requiredPerWalletUsd)}.
              {st.short ? ` Brakuje ${money(st.shortfallUsd)} — dosyp USDC albo ${sym} na portfel główny.` : ''}
            </span>
          </div>
        )}

        {st.master && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn" disabled={!!st.busy || n === 0} onClick={() => setAsk('collect')}>
              Zbierz na portfel główny
            </button>
            <button className="btn btn-primary" disabled={!!st.busy || n === 0 || !canSplit} onClick={() => setAsk('distribute')}>
              Rozdziel po równo{canSplit ? ` (po ok. ${money(usdcEach)} + ${nat(natEach)})` : ''}
            </button>
            {st.busy && <span className="small muted">trwa: {st.busy}…</span>}
          </div>
        )}

        <DataTable rows={st.wallets} columns={columns} rowKey={(r) => r.id} empty={meta.empty} maxHeight={320} />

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
          title={ask === 'collect' ? `Zebrać USDC i ${sym} na portfel główny?` : `Rozdzielić USDC i ${sym} po równo?`}
          confirmLabel={ask === 'collect' ? 'Zbierz' : 'Rozdziel'}
          onConfirm={() => op(ask)}
          onClose={() => setAsk(null)}
        >
          {ask === 'collect' ? (
            <p>
              USDC i {sym} z {n} kont FOMO trafią na portfel główny (na każdym koncie zostaje {nat(st.keepNative)} na opłaty). Do czasu rozdzielenia konta nie będą miały środków na callouty.
            </p>
          ) : (
            <>
              <p>
                Z portfela głównego pójdzie po ok. {money(usdcEach)} USDC i {nat(natEach)} na każde z {n} kont FOMO (minus opłaty).
              </p>
              {usdcEach + natEach * st.nativeUsd < st.requiredPerWalletUsd && (
                <p className="warn-text">⚠ To mniej niż {money(st.requiredPerWalletUsd)} potrzebne na callout — z samym tym przelewem konta nie kupią pozycji pod Thesis.</p>
              )}
            </>
          )}
        </ConfirmModal>
      )}
    </Panel>
  );
}

export const FomoMasterSettings = () => <FomoMasterPanel chain="sol" />;
export const FomoMasterBnbSettings = () => <FomoMasterPanel chain="bnb" />;
