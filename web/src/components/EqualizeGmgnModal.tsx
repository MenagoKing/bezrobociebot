import { useEffect, useState } from 'react';
import { planTopUp } from '../../../shared/equalize.ts';
import type { TradingWallet } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { fmtSol } from '../format.ts';
import { toast, useStore } from '../store.ts';
import { ActionButton, Modal } from './ui.tsx';

const GAS = 0.00003; // gaz jednego przelewu BNB (z zapasem)
const MAX_SEND = 0.01; // limit serwera na jeden przelew (/api/account/send-gas)

// liczymy w całych setnych milionowych BNB — bez błędów zaokrągleń
const toUnits = (bnb: number) => BigInt(Math.floor(bnb * 1e8));
const toBnb = (units: bigint) => Number(units) / 1e8;

const nameOf = (w: TradingWallet) => w.label || `Portfel #${w.id}`;

/**
 * Doładowanie kont GMGN do równej kwoty w USD (BNB), żeby każde mogło handlować. Płacą konta GMGN, które mają więcej.
 * Przelewy po kolei przez /api/account/send-gas (tylko między portfelami bota). Uruchamia człowiek, po obejrzeniu planu.
 */
export function EqualizeGmgnModal({ wallets, onClose, onRefresh }: { wallets: TradingWallet[]; onClose: () => void; onRefresh: () => Promise<unknown> }) {
  const extra = useStore((st) => st.wallet.extra);
  const live = useStore((st) => (st.session?.mode === 'live' ? st.session : null));
  /** tylko salda z BNB Chain — panel może akurat pokazywać inną sieć EVM */
  const infoOf = (w: TradingWallet) => extra.find((x) => x.id === w.id && x.chain === 'bsc');
  const balanceOf = (w: TradingWallet) => infoOf(w)?.nativeBalance ?? null;
  const price = wallets.map((w) => infoOf(w)?.nativeUsd ?? 0).find((p) => p > 0) ?? 0;
  const [usdInput, setUsdInput] = useState('1.5');
  const usd = Number(usdInput.replace(',', '.'));
  const target = price > 0 ? usd / price : 0;
  const amountOk = Number.isFinite(usd) && usd > 0 && target > 0 && target <= MAX_SEND;
  const [skipped, setSkipped] = useState<Set<number>>(new Set());
  const [fresh, setFresh] = useState(false);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<{ ok: boolean; text: string }[] | null>(null);

  useEffect(() => {
    void onRefresh().finally(() => setFresh(true));
  }, []);

  const picked = wallets.filter((w) => !skipped.has(w.id) && balanceOf(w) !== null);
  // braki poniżej 10% kwoty pomijamy — gaz za takie drobne się nie opłaca
  const plan = amountOk ? planTopUp(picked.map((w) => toUnits(balanceOf(w)!)), toUnits(target), toUnits(GAS), toUnits(target / 10)) : { transfers: [], unfunded: [] };
  const transfers = plan.transfers.map((t) => ({ from: picked[t.from]!, to: picked[t.to]!, amount: toBnb(t.value) }));
  const total = transfers.reduce((a, t) => a + t.amount, 0);
  const unknown = wallets.filter((w) => balanceOf(w) === null).length;

  const run = async () => {
    const todo = transfers; // plan z chwili kliknięcia — salda zmieniają się w trakcie
    const done: { ok: boolean; text: string }[] = [];
    let failures = 0;
    setRunning(true);
    setLog([]);
    try {
      for (const t of todo) {
        if (done.length > 0) await new Promise((r) => setTimeout(r, 1500));
        const line = `${nameOf(t.from)} → ${nameOf(t.to)}: ${t.amount.toFixed(6)} BNB`;
        try {
          await api.post<{ tx: string }>('/api/account/send-gas', { fromWalletId: t.from.id, toWalletId: t.to.id, chain: 'bsc', amount: t.amount });
          done.push({ ok: true, text: `✓ ${line}` });
          failures = 0;
          setLog([...done]);
        } catch (err) {
          const msg = (err as Error).message;
          done.push({ ok: false, text: `${line} — błąd: ${msg}` });
          setLog([...done]);
          // sesja live albo trzy błędy z rzędu — coś jest nie tak, nie ma sensu próbować dalej
          if (/sesj/.test(msg) || ++failures >= 3) break;
        }
      }
    } finally {
      setRunning(false);
      const sent = done.filter((d) => d.ok).length;
      toast(`Wysłano ${sent} z ${todo.length} przelewów`, sent === todo.length ? 'ok' : 'info', 10000);
      void onRefresh();
    }
  };

  return (
    <Modal
      title="Doładuj konta GMGN po równo"
      wide
      onClose={() => !running && onClose()}
      footer={
        <>
          <button className="btn" disabled={running} onClick={onClose}>
            Zamknij
          </button>
          {log === null && (
            <ActionButton className="btn-primary" disabled={!fresh || !!live || transfers.length === 0} onClick={run}>
              {!fresh ? 'Odświeżam salda…' : `Wyślij przelewy (${transfers.length})`}
            </ActionButton>
          )}
        </>
      }
    >
      {log !== null ? (
        <>
          {log.map((l) => (
            <div key={l.text} className={`small ${l.ok ? 'pos' : 'warn-text'}`}>
              {l.text}
            </div>
          ))}
          <div className="small muted">{running ? 'Rozsyłam…' : 'Koniec. Otwórz okno jeszcze raz, żeby zobaczyć, czego brakuje.'}</div>
        </>
      ) : (
        <>
          {live && (
            <div className="warn-box small">
              Wysyłka zablokowana: trwa sesja live #{live.id}. Serwer nie pozwala wtedy przelewać między portfelami — zakończ sesję (sama pauza nie wystarczy).
            </div>
          )}
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <label className="muted" htmlFor="topup-usd">Każde konto ma mieć</label>
            <input id="topup-usd" style={{ width: 80 }} value={usdInput} onChange={(e) => setUsdInput(e.target.value)} />
            <span className="muted">USD w BNB{amountOk ? ` (≈ ${target.toFixed(5)} BNB)` : ''}</span>
            {fresh && !amountOk && <span className="warn-text">{price > 0 ? `podaj kwotę od 0 do ${(MAX_SEND * price).toFixed(2)} USD` : 'brak kursu BNB — odśwież salda'}</span>}
          </div>
          <div className="small muted">
            Brakującą resztę dosyłają konta GMGN, które mają więcej; żadne nie schodzi poniżej tej kwoty. Każdy przelew to prawdziwa transakcja, nie da się jej cofnąć.
          </div>
          {unknown > 0 && <div className="warn-text small">Bez salda z BNB Chain (pominięte): {unknown}. Kliknij odśwież albo włącz sieć BNB w ustawieniach.</div>}
          <div className="table-wrap" style={{ maxHeight: 260 }}>
            <table>
              <thead>
                <tr>
                  <th />
                  <th>Konto GMGN</th>
                  <th className="num">Saldo</th>
                </tr>
              </thead>
              <tbody>
                {wallets.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Wyrównaj ${nameOf(w)}`}
                        disabled={balanceOf(w) === null}
                        checked={!skipped.has(w.id) && balanceOf(w) !== null}
                        onChange={() =>
                          setSkipped((prev) => {
                            const n = new Set(prev);
                            if (n.has(w.id)) n.delete(w.id);
                            else n.add(w.id);
                            return n;
                          })
                        }
                      />
                    </td>
                    <td>{nameOf(w)}</td>
                    <td className="num mono">{fmtSol(balanceOf(w), false, 'BNB')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {plan.unfunded.length > 0 && (
            <div className="warn-text small">
              Zabraknie środków dla {plan.unfunded.length} kont — zmniejsz kwotę albo dosyp BNB na któreś konto GMGN.
            </div>
          )}
          {transfers.length > 0 ? (
            <div className="small">
              <b>{transfers.length}</b> przelewów, razem <b className="mono">{total.toFixed(5)} BNB</b> (≈ {(total * price).toFixed(2)} USD).
              {transfers.map((t) => (
                <div key={t.to.id}>
                  {nameOf(t.from)} → {nameOf(t.to)}: <span className="mono">{t.amount.toFixed(6)} BNB</span>
                </div>
              ))}
            </div>
          ) : (
            fresh && amountOk && plan.unfunded.length === 0 && <div className="small muted">Wszystkie zaznaczone konta mają już tę kwotę.</div>
          )}
        </>
      )}
    </Modal>
  );
}
