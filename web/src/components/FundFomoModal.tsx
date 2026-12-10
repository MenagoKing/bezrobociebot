import { useEffect, useState } from 'react';
import { fomoNeedBnb, planFund } from '../../../shared/fomoFund.ts';
import type { TradingWallet } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { toast, useStore } from '../store.ts';
import { ActionButton, Modal } from './ui.tsx';

const GAS = 0.00003; // gaz jednego przelewu BNB (z zapasem)
const KEEP = 0.0002; // tyle zostaje na koncie źródłowym
const MAX_SEND = 0.01; // limit serwera na jeden przelew (/api/account/send-gas)

const toUnits = (bnb: number) => BigInt(Math.ceil(bnb * 1e8));
const toBnb = (units: bigint) => Number(units) / 1e8;
const nameOf = (w: TradingWallet) => w.label || `Portfel #${w.id}`;

interface Info {
  logins: Record<string, string>;
  cash: Record<string, number>;
  buyMinUsd: number;
}

/**
 * Dopełnia zalogowane konta FOMO do progu publikacji BNB-em z kont niezalogowanych (zamknięte / wylogowane).
 * Przelewy po kolei przez /api/account/send-gas. Uruchamia człowiek, po obejrzeniu planu.
 */
export function FundFomoModal({ wallets, onClose, onRefresh }: { wallets: TradingWallet[]; onClose: () => void; onRefresh: () => Promise<unknown> }) {
  const extra = useStore((st) => st.wallet.extra);
  const live = useStore((st) => (st.session?.mode === 'live' ? st.session : null));
  const infoOf = (w: TradingWallet) => extra.find((x) => x.id === w.id && x.chain === 'bsc');
  const balanceOf = (w: TradingWallet) => infoOf(w)?.nativeBalance ?? null;
  const price = wallets.map((w) => infoOf(w)?.nativeUsd ?? 0).find((p) => p > 0) ?? 0;
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<Set<number>>(new Set());
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<{ ok: boolean; text: string }[] | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const [, logins, cash, auto] = await Promise.all([
          onRefresh(),
          api.get<{ address: string; status: { state: string } }[]>(`/api/callout/fomo-login?addrs=${wallets.map((w) => w.address).join(',')}`),
          api.get<Record<string, number>>('/api/callout/fomo-cash'),
          api.get<{ config: { platforms: { fomo: { buyMinUsd: number } } } }>('/api/callout/auto'),
        ]);
        setInfo({ logins: Object.fromEntries(logins.map((l) => [l.address.toLowerCase(), l.status.state])), cash, buyMinUsd: auto.config.platforms.fomo.buyMinUsd });
      } catch (err) {
        setError((err as Error).message);
      }
    })();
  }, []);

  const stateOf = (w: TradingWallet) => info?.logins[w.address.toLowerCase()];
  const known = wallets.filter((w) => balanceOf(w) !== null);
  // źródła tylko pewne: zamknięte albo wylogowane (stan „nieznany”/weryfikacja — nie ruszamy)
  const idle = known.filter((w) => (stateOf(w) === 'closed' || stateOf(w) === 'logged_out') && balanceOf(w)! > KEEP + GAS);
  const sources = idle.filter((w) => !skipped.has(w.id));
  const targets = known.filter((w) => stateOf(w) === 'logged_in' && w.enabled);
  const needs = info && price > 0 ? targets.map((w) => fomoNeedBnb(balanceOf(w)!, info.cash[w.address.toLowerCase()] ?? 0, price, info.buyMinUsd)) : [];
  const plan = planFund(
    sources.map((w) => toUnits(Math.max(0, balanceOf(w)! - KEEP))),
    needs.map((n) => (n > 0 ? toUnits(n) : 0n)),
    toUnits(GAS),
    BigInt(Math.floor(MAX_SEND * 1e8)),
  );
  const transfers = plan.transfers.map((t) => ({ from: sources[t.from]!, to: targets[t.to]!, amount: toBnb(t.value) }));
  const total = transfers.reduce((a, t) => a + t.amount, 0);
  const readyNow = needs.filter((n) => n <= 0).length;
  const readyAfter = needs.length - plan.unfunded.length;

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
      title="Dopełnij zalogowane konta FOMO"
      wide
      onClose={() => !running && onClose()}
      footer={
        <>
          <button className="btn" disabled={running} onClick={onClose}>
            Zamknij
          </button>
          {log === null && (
            <ActionButton className="btn-primary" disabled={!info || !!live || transfers.length === 0} onClick={run}>
              {!info && !error ? 'Sprawdzam logowania i salda…' : `Wyślij przelewy (${transfers.length})`}
            </ActionButton>
          )}
        </>
      }
    >
      {log !== null ? (
        <>
          {log.map((l, i) => (
            <div key={i} className={`small ${l.ok ? 'pos' : 'warn-text'}`}>
              {l.text}
            </div>
          ))}
          <div className="small muted">{running ? 'Rozsyłam… nie zamykaj tej karty.' : 'Koniec. Otwórz okno jeszcze raz, żeby zobaczyć, czego brakuje.'}</div>
        </>
      ) : (
        <>
          {live && <div className="warn-box small">Wysyłka zablokowana: trwa sesja live #{live.id}. Zakończ sesję (sama pauza nie wystarczy).</div>}
          {error && <div className="warn-box small">Nie udało się sprawdzić kont: {error}</div>}
          <div className="small muted">
            BNB z niezalogowanych kont FOMO trafia na zalogowane — tylko tyle, ile brakuje do progu publikacji, od najmniejszych braków. Cash i SOL zostają na miejscu. Każdy przelew to prawdziwa transakcja, nie da się jej cofnąć.
          </div>
          {info && (
            <>
              <div className="small">
                Konta zalogowane: <b>{targets.length}</b>, próg spełnia teraz <b>{readyNow}</b>, po przelewach <b>{readyAfter}</b>.
              </div>
              <div className="small muted">Skąd brać (odznacz konto, które chcesz jeszcze zalogować i zostawić z pieniędzmi):</div>
              {idle.length === 0 && <div className="small muted">Brak niezalogowanych kont z BNB.</div>}
              <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
                {idle.map((w) => (
                  <label key={w.id} className="small">
                    <input
                      type="checkbox"
                      checked={!skipped.has(w.id)}
                      onChange={() =>
                        setSkipped((prev) => {
                          const n = new Set(prev);
                          if (n.has(w.id)) n.delete(w.id);
                          else n.add(w.id);
                          return n;
                        })
                      }
                    />{' '}
                    {nameOf(w)} <span className="mono muted">{balanceOf(w)!.toFixed(5)} BNB</span>
                  </label>
                ))}
              </div>
              {plan.unfunded.length > 0 && <div className="warn-text small">Nie starczy BNB dla: {plan.unfunded.map((i) => nameOf(targets[i]!)).join(', ')}.</div>}
              {transfers.length > 0 && (
                <div className="small">
                  <b>{transfers.length}</b> przelewów, razem <b className="mono">{total.toFixed(5)} BNB</b> (≈ {(total * price).toFixed(2)} USD).
                  {transfers.map((t) => (
                    <div key={`${t.from.id}-${t.to.id}`}>
                      {nameOf(t.from)} → {nameOf(t.to)}: <span className="mono">{t.amount.toFixed(6)} BNB</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}
    </Modal>
  );
}
