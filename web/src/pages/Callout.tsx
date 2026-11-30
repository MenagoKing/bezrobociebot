import { useEffect, useMemo, useRef, useState } from 'react';
import type { AccountInfo, TokenInfo } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { addressUrl, chainName } from '../chains.ts';
import { ExtLink } from '../components/ExtLink.tsx';
import { ActionButton, Badge, Empty, PageHeader, PageIcons, Panel } from '../components/ui.tsx';
import { fmtSol } from '../format.ts';
import { buildRows, loadNames, loadSources, SourceIcon } from './Account.tsx';
import { openExternal } from '../openExternal.ts';
import { toast, useStore } from '../store.ts';

const DRAFT_KEY = 'soldesk.callout.draft';

const CALLOUT_CSS = `
.co-top { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(300px, 1fr); gap: 16px; align-items: start; }
.co-sec + .co-sec { margin-top: 24px; }
.co-label { display: flex; align-items: center; gap: 9px; margin-bottom: 11px; font-size: 12.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.6px; color: var(--muted); }
.co-step { width: 22px; height: 22px; display: grid; place-items: center; border-radius: 50%; background: var(--blue-bg); color: #d8ceff; font-size: 12px; font-weight: 700; letter-spacing: 0; }

/* krok 1: token */
.co-token { display: flex; align-items: center; gap: 14px; padding: 13px 15px; margin-bottom: 10px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg-2); }
.co-token-ico { flex: none; width: 46px; height: 46px; display: grid; place-items: center; overflow: hidden; border-radius: 50%; background: var(--panel-2); border: 1px solid var(--line-2); color: var(--muted); font-weight: 700; font-size: 18px; }
.co-token-ico img { width: 100%; height: 100%; object-fit: cover; }
.co-token-info { flex: 1; min-width: 0; }
.co-token-name { font-size: 17px; }
.co-token-addr { margin-top: 3px; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.co-token-input { width: 100%; }

/* krok 2: tekst */
.co-editor { border: 1px solid var(--line-2); border-radius: 12px; background: var(--bg-2); overflow: hidden; transition: border-color 0.12s, box-shadow 0.12s; }
.co-editor:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(139, 108, 255, 0.18); }
.co-editor textarea, .co-editor textarea:focus { display: block; min-height: 150px; padding: 16px 18px; border: 0; border-radius: 0; background: transparent; box-shadow: none; font-size: 16px; line-height: 1.55; }
.co-editor-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; margin-top: 12px; font-size: 13.5px; }

/* krok 3: trzy sposoby publikacji */
.co-actions { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.co-actions .co-act { flex-direction: column; align-items: flex-start; justify-content: flex-start; gap: 2px; padding: 13px 16px; border-radius: 12px; white-space: normal; text-align: left; }
.co-act-title { font-size: 15px; font-weight: 700; }
.co-act-sub { font-size: 12.5px; font-weight: 500; line-height: 1.35; opacity: 0.78; }

/* portfele w panelu */
.co-w-head { flex-wrap: wrap; }
.co-count { margin-left: 8px; padding: 2px 9px; border-radius: 20px; background: rgba(127, 139, 156, 0.13); color: var(--text); font-size: 12px; letter-spacing: 0; }
.co-w-head .co-w-search { width: 250px; padding: 7px 11px; font-size: 13.5px; }
.co-w-cols, .co-w-row { display: grid; grid-template-columns: minmax(200px, 0.7fr) minmax(0, 2fr) 190px 110px 214px; grid-template-areas: 'id addr login bal actions'; align-items: center; gap: 8px 18px; padding: 14px 18px; }
.co-w-cols { padding-top: 9px; padding-bottom: 9px; background: var(--bg-2); border-bottom: 1px solid var(--line); color: var(--faint); font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; }
.co-w-row + .co-w-row { border-top: 1px solid var(--line); }
.co-w-row:hover { background: rgba(255, 255, 255, 0.02); }
.co-w-row.bot-active, .co-w-row.bot-active:hover { background: rgba(25, 195, 125, 0.05); }
.co-w-id { grid-area: id; display: flex; align-items: center; gap: 13px; min-width: 0; }
.co-w-id .bot-avatar { width: 44px; height: 44px; font-size: 17px; border-radius: 12px; }
.co-w-name { font-size: 16px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.co-w-addr { grid-area: addr; min-width: 0; font-size: 13.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.co-w-login { grid-area: login; min-width: 0; }
.co-w-bal { grid-area: bal; text-align: right; font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 15px; white-space: nowrap; }
.co-w-actions { grid-area: actions; display: flex; justify-content: flex-end; gap: 8px; }

/* selektor bota w publikacji */
.co-bot-select { width: 100%; margin-bottom: 12px; }

@media (max-width: 1250px) {
  .co-top { grid-template-columns: minmax(0, 1fr); }
  .co-w-cols { display: none; }
  .co-w-row { grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: 'id login' 'addr bal' 'actions actions'; }
  .co-w-login { justify-self: end; }
  .co-w-actions { justify-content: flex-start; }
}
@media (max-width: 820px) {
  .co-w-head .co-w-search { width: 100%; }
  .co-w-row { grid-template-columns: minmax(0, 1fr); grid-template-areas: 'id' 'login' 'addr' 'bal' 'actions'; }
  .co-w-login { justify-self: start; }
  .co-w-bal { text-align: left; }
  .co-w-actions { justify-content: flex-start; }
}
`;

function looksLikeAddress(q: string): boolean {
  return /0x[0-9a-fA-F]{40}/.test(q) || /[1-9A-HJ-NP-Za-km-z]{32,44}/.test(q);
}

// Typy stanu logowania (zgodne z backendem)
type PumpLoginState = 'logged_in' | 'logged_out' | 'terms' | 'verification' | 'unknown' | 'closed';
interface PumpLoginStatus {
  state: PumpLoginState;
  account: string | null;
  message: string;
}

type LoginTone = 'green' | 'red' | 'amber' | 'gray';
const LOGIN_LABEL: Record<PumpLoginState, [string, LoginTone]> = {
  logged_in: ['Zalogowany', 'green'],
  logged_out: ['Niezalogowany', 'red'],
  signing_in: ['Trwa logowanie w oknie', 'amber'],
  terms: ['Zaakceptuj regulamin w oknie', 'amber'],
  verification: ['Weryfikacja Cloudflare w oknie', 'amber'],
  unknown: ['Nieznany stan', 'amber'],
  closed: ['Okno zamknięte', 'gray'],
};

const loginIcon = (d: string) => (
  <svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
const LOGIN_ICON: Record<LoginTone, ReturnType<typeof loginIcon>> = {
  green: loginIcon('M5 12.5l4.5 4.5L19 7.5'),
  red: loginIcon('M6 6l12 12M18 6L6 18'),
  amber: loginIcon('M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z'),
  gray: loginIcon('M4 6h16v12H4zM4 10h16'),
};

function ago(ts: number | null, now: number): string {
  if (ts === null) return '—';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return 'przed chwilą';
  if (s < 60) return `${s} s temu`;
  return `${Math.floor(s / 60)} min temu`;
}

export function Callout() {
  const sessionToken = useStore((s) => s.token);

  // token: z bieżącej sesji albo wpisany ręcznie (CA lub link)
  const [manual, setManual] = useState('');
  const [manualToken, setManualToken] = useState<TokenInfo | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  useEffect(() => {
    const q = manual.trim();
    setManualToken(null);
    setTokenError(null);
    if (!q) return;
    if (!looksLikeAddress(q)) {
      setTokenError('Wklej adres kontraktu (CA) albo link do tokena');
      return;
    }
    let cancelled = false;
    setResolving(true);
    const t = setTimeout(() => {
      api
        .get<TokenInfo>(`/api/token/resolve?address=${encodeURIComponent(q)}`)
        .then((tok) => !cancelled && setManualToken(tok))
        .catch((e) => !cancelled && setTokenError((e as Error).message))
        .finally(() => !cancelled && setResolving(false));
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(t);
      setResolving(false);
    };
  }, [manual]);

  const usingManual = manual.trim().length > 0;
  const token = usingManual ? manualToken : sessionToken;
  const isSessionToken = !!token && !!sessionToken && token.address === sessionToken.address;

  const [draft, setDraft] = useState(() => localStorage.getItem(DRAFT_KEY) ?? '');
  useEffect(() => localStorage.setItem(DRAFT_KEY, draft), [draft]);

  const hasText = draft.trim().length > 0;
  const finalText = draft.trim();

  // ----- STANY DLA WIELU BOTÓW -----
  // botsLogin: { address, status, lastChecked }
  const [botsLogin, setBotsLogin] = useState<{ address: string; status: PumpLoginStatus; lastChecked: number | null }[]>([]);
  const [selectedBot, setSelectedBot] = useState<string | null>(null); // adres wybranego bota do publikacji

  // pobranie listy portfeli (do wyciągnięcia adresów botów)
  const wallet = useStore((s) => s.wallet);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<AccountInfo>('/api/account')
      .then(setAccount)
      .catch((e) => setAccountError((e as Error).message));
  }, []);

  const botAddresses = useMemo(() => {
    if (!account) return [];
    const rows = buildRows(account).filter((r) => r.kind === 'solana' && (r.active || r.role === 'reserve')); // aktywne i rezerwowe boty
    return rows.map((r) => r.address);
  }, [account]);

  // inicjalne pobranie stanów dla wszystkich botów
  useEffect(() => {
    if (botAddresses.length === 0) return;
    api
      .get<{ address: string; status: PumpLoginStatus }[]>(`/api/callout/bots-login?addrs=${botAddresses.join(',')}`)
      .then((list) => {
        const now = Date.now();
        setBotsLogin(list.map((item) => ({ ...item, lastChecked: now })));
      })
      .catch(() => {});
  }, [botAddresses.join(',')]);

  // cykliczne odświeżanie (co 4s dla nie-zalogowanych, co 60s dla zalogowanych)
  useEffect(() => {
    if (botAddresses.length === 0) return;
    let inFlight = false;
    const interval = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      api
        .get<{ address: string; status: PumpLoginStatus }[]>(`/api/callout/bots-login?addrs=${botAddresses.join(',')}`)
        .then((list) => {
          const now = Date.now();
          setBotsLogin((prev) => {
            const updated = [...prev];
            for (const item of list) {
              const idx = updated.findIndex((b) => b.address === item.address);
              if (idx >= 0) {
                updated[idx] = { ...updated[idx], status: item.status, lastChecked: now };
              } else {
                updated.push({ address: item.address, status: item.status, lastChecked: now });
              }
            }
            return updated;
          });
        })
        .catch(() => {})
        .finally(() => { inFlight = false; });
    }, 4000); // częste odświeżanie dla wszystkich
    return () => clearInterval(interval);
  }, [botAddresses.join(',')]);

  // funkcja logowania konkretnego bota (otwiera okno i sprawdza)
  const loginBot = async (address: string) => {
    try {
      const status = await api.post<PumpLoginStatus>('/api/callout/bot-login', { address });
      setBotsLogin((prev) => {
        const idx = prev.findIndex((b) => b.address === address);
        const now = Date.now();
        if (idx >= 0) {
          const updated = [...prev];
          updated[idx] = { address, status, lastChecked: now };
          return updated;
        } else {
          return [...prev, { address, status, lastChecked: now }];
        }
      });
      if (status.state === 'logged_in') {
        toast(`Zalogowano na pump.fun jako ${status.account || 'nieznane konto'}`, 'ok');
      } else if (status.state === 'logged_out') {
        toast('Okno Chrome otwarte – zaloguj się ręcznie (Sign in → Google)', 'info', 8000);
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  // publikacja callouta z wybranego konta
  const insertInPump = async () => {
    if (!selectedBot) {
      toast('Wybierz konto bota do publikacji', 'warn');
      return;
    }
    // najpierw upewniamy się, że bot jest zalogowany (odświeżamy)
    try {
      const status = await api.post<PumpLoginStatus>('/api/callout/bot-login', { address: selectedBot });
      if (status.state !== 'logged_in') {
        toast(status.message, 'warn', 12000);
        return;
      }
    } catch (e) {
      toast((e as Error).message, 'error');
      return;
    }

    await navigator.clipboard.writeText(finalText).catch(() => undefined);
    try {
      const r = await api.post<{ status: 'ready' | 'login_required' | 'partial'; message: string }>('/api/callout/open-pump', {
        text: finalText,
        tokenAddress: token?.address ?? null,
        chain: token?.chain ?? null,
        botAddress: selectedBot,
      });
      if (r.status === 'login_required') {
        // zaktualizuj stan w lokalnej liście
        setBotsLogin((prev) =>
          prev.map((b) => (b.address === selectedBot ? { ...b, status: { state: 'logged_out', account: null, message: r.message } } : b))
        );
      }
      toast(r.message, r.status === 'ready' ? 'ok' : 'warn', 12000);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  // dla widoku portfeli: pomocnicze
  const names = useMemo(loadNames, []);
  const sources = useMemo(loadSources, []);

  const loggedInBots = botsLogin.filter((b) => b.status.state === 'logged_in');

  return (
    <div className="big-ui">
      <style>{CALLOUT_CSS}</style>
      <PageHeader icon={PageIcons.megaphone} title="Callout" desc="Napisz tekst, wybierz konto bota i opublikuj na pump.fun." />

      <div className="co-top">
        {/* PANEL KREATORA CALLOUTA */}
        <Panel
          title="Nowy callout"
          actions={
            <button className="btn btn-ghost btn-sm" onClick={() => setDraft('')} disabled={!draft}>
              Wyczyść tekst
            </button>
          }
        >
          <div className="co-sec">
            <div className="co-label">
              <span className="co-step">1</span>Token
            </div>
            <div className="co-token">
              <span className="co-token-ico">{token?.imageUrl ? <img src={token.imageUrl} alt="" /> : (token?.symbol.slice(0, 1).toUpperCase() ?? '?')}</span>
              <div className="co-token-info">
                {token ? (
                  <>
                    <div className="row" style={{ gap: 8 }}>
                      <b className="co-token-name">{token.name}</b>
                      <span className="muted">({token.symbol})</span>
                      <span className="badge b-cyan">{chainName(token.chain)}</span>
                      <Badge tone={isSessionToken ? 'green' : 'gray'}>{isSessionToken ? 'token bieżącej sesji' : 'wpisany ręcznie'}</Badge>
                    </div>
                    <div className="co-token-addr mono faint" title={token.address}>
                      {token.address}
                    </div>
                  </>
                ) : resolving ? (
                  <span className="muted">Szukam tokena…</span>
                ) : (
                  <>
                    <b className="co-token-name">Brak tokena</b>
                    <div className="small muted">Wklej niżej adres kontraktu albo link — albo uruchom sesję, wtedy token podstawi się sam.</div>
                  </>
                )}
              </div>
            </div>
            <input
              className="mono co-token-input"
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              placeholder={sessionToken ? `Inny token? Wklej CA albo link (puste = ${sessionToken.symbol} z bieżącej sesji)` : 'Wklej adres kontraktu (CA) albo link z pump.fun'}
              spellCheck={false}
              aria-label="CA albo link tokena"
            />
            {tokenError && (
              <div className="err-box small" style={{ marginTop: 10 }}>
                {tokenError}
              </div>
            )}
          </div>

          <div className="co-sec">
            <div className="co-label">
              <span className="co-step">2</span>Tekst
            </div>
            <div className="co-editor">
              <textarea rows={6} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Wpisz tekst calloutu…" maxLength={2000} aria-label="Tekst calloutu" />
            </div>
            <div className="co-editor-foot">
              <span className="grow" />
              <span className="faint mono">{finalText.length} znaków</span>
            </div>
          </div>

          <div className="co-sec">
            <div className="co-label">
              <span className="co-step">3</span>Publikacja
            </div>
            <div style={{ marginBottom: 12 }}>
              <select
                className="co-bot-select"
                value={selectedBot ?? ''}
                onChange={(e) => setSelectedBot(e.target.value || null)}
                disabled={loggedInBots.length === 0}
              >
                <option value="">{loggedInBots.length === 0 ? 'Brak zalogowanych botów' : '-- Wybierz konto do publikacji --'}</option>
                {loggedInBots.map((b) => {
                  const name = names[b.address.toLowerCase()] ?? `Bot ${b.address.slice(0, 4)}`;
                  return (
                    <option key={b.address} value={b.address}>
                      {name} ({b.status.account || b.address.slice(0, 8)})
                    </option>
                  );
                })}
              </select>
            </div>
            <div className="co-actions">
              <ActionButton
                className="btn-primary co-act"
                onClick={insertInPump}
                disabled={!hasText || !selectedBot}
                title="Otwiera pump.fun w oknie Chrome wybranego bota, wstawia tekst i publikuje."
              >
                <span className="co-act-title">Wstaw i opublikuj</span>
                <span className="co-act-sub">Z wybranego konta bota</span>
              </ActionButton>
            </div>
          </div>
        </Panel>

        {/* PANEL Z LISTĄ BOTÓW I STANEM LOGOWANIA */}
        <WalletsPanel
          account={account}
          accountError={accountError}
          botsLogin={botsLogin}
          onBotLogin={loginBot}
          names={names}
          sources={sources}
          wallet={wallet}
        />
      </div>
    </div>
  );
}

// ---------- WALLETS PANEL (lista botów) ----------

interface WalletRow {
  key: string;
  name: string;
  role: 'active' | 'trading' | 'trading-off' | 'reserve';
  address: string;
  balance: number | null;
}

const ROLE_BADGE: Record<WalletRow['role'], [string, 'green' | 'cyan' | 'gray']> = {
  active: ['Aktywny bot', 'green'],
  trading: ['Handlowy', 'cyan'],
  'trading-off': ['Handlowy · wyłączony', 'gray'],
  reserve: ['W rezerwie', 'gray'],
};
const ROLE_ORDER: WalletRow['role'][] = ['active', 'trading', 'trading-off', 'reserve'];

type LoginTab = 'all' | 'in' | 'out';
const TAB_LABEL: Record<LoginTab, string> = { all: 'Wszystkie', in: 'Zalogowane', out: 'Czekają na logowanie' };
const TABS: LoginTab[] = ['in', 'out', 'all'];

function WalletsPanel({
  account,
  accountError,
  botsLogin,
  onBotLogin,
  names,
  sources,
  wallet,
}: {
  account: AccountInfo | null;
  accountError: string | null;
  botsLogin: { address: string; status: PumpLoginStatus; lastChecked: number | null }[];
  onBotLogin: (address: string) => void;
  names: Record<string, string>;
  sources: Record<string, number>;
  wallet: any;
}) {
  const rows = useMemo<WalletRow[]>(() => {
    if (!account) return [];
    const out: WalletRow[] = buildRows(account)
      .filter((r) => r.kind === 'solana')
      .map((r) => ({
        key: `bot:${r.key}`,
        name: names[r.address.toLowerCase()] ?? `Bot ${r.address.slice(0, 4)}`,
        role: r.active ? 'active' : 'reserve',
        address: r.address,
        balance: r.active && wallet.address === r.address ? wallet.solBalance : null,
      }));
    for (const w of (account.tradingWallets ?? []).filter((x) => x.kind === 'solana')) {
      out.push({
        key: `tw:${w.id}`,
        name: w.label || `Portfel #${w.id}`,
        role: w.enabled ? 'trading' : 'trading-off',
        address: w.address,
        balance: wallet.extra.find((x: any) => x.id === w.id)?.nativeBalance ?? null,
      });
    }
    // sortowanie: najpierw zalogowane, potem reszta
    const loginMap = new Map(botsLogin.map((b) => [b.address, b.status]));
    const isLoggedIn = (addr: string) => loginMap.get(addr)?.state === 'logged_in';
    return out.sort((a, b) => Number(isLoggedIn(b.address)) - Number(isLoggedIn(a.address)) || ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role));
  }, [account, names, wallet, botsLogin]);

  const [tab, setTab] = useState<LoginTab>('in');
  const [query, setQuery] = useState('');

  const loginMap = useMemo(() => new Map(botsLogin.map((b) => [b.address, b])), [botsLogin]);
  const inCount = rows.filter((r) => loginMap.get(r.address)?.status.state === 'logged_in').length;
  const counts: Record<LoginTab, number> = { all: rows.length, in: inCount, out: rows.length - inCount };

  const q = query.trim().toLowerCase();
  const visible = rows.filter((r) => {
    const isLogged = loginMap.get(r.address)?.status.state === 'logged_in';
    const tabOk = tab === 'all' || (tab === 'in') === isLogged;
    const searchOk = !q || r.name.toLowerCase().includes(q) || r.address.toLowerCase().includes(q);
    return tabOk && searchOk;
  });

  const loginBadge = (addr: string) => {
    const entry = loginMap.get(addr);
    if (!entry) return <Badge tone="gray">Nie sprawdzono</Badge>;
    const { status, lastChecked } = entry;
    if (status.state === 'verification') {
      return (
        <span style={{ cursor: 'pointer' }} title={status.message} onClick={() => onBotLogin(addr)}>
          <Badge tone="amber" dot pulse>Potwierdź Cloudflare</Badge>
        </span>
      );
    }
    const [label, tone] = LOGIN_LABEL[status.state];
    const waiting = tone === 'amber';
    return (
      <span title={status.state === 'logged_in' ? `Konto: ${status.account || '?'}` : status.message}>
        <Badge tone={tone} dot pulse={waiting}>
          {label}
        </Badge>
      </span>
    );
  };

  return (
    <section className="panel">
      <div className="panel-head co-w-head">
        <div className="panel-title">
          Portfele w panelu<span className="co-count">{rows.length}</span>
        </div>
        {rows.length > 0 && (
          <div className="row">
            <div className="seg seg-sm">
              {TABS.map((t) => (
                <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
                  {TAB_LABEL[t]} · {counts[t]}
                </button>
              ))}
            </div>
            {rows.length > 6 && <input className="co-w-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Szukaj po nazwie lub adresie" spellCheck={false} aria-label="Szukaj portfela" />}
          </div>
        )}
      </div>
      <div className="panel-body flush">
        {accountError ? (
          <div className="err-box small" style={{ margin: 14 }}>{accountError}</div>
        ) : !account ? (
          <Empty>Ładowanie…</Empty>
        ) : rows.length === 0 ? (
          <Empty>Brak portfeli — dodasz je w zakładce Konta.</Empty>
        ) : (
          <>
            <div className="co-w-cols" aria-hidden="true">
              <span>Portfel</span>
              <span>Adres</span>
              <span>pump.fun</span>
              <span className="right">Saldo</span>
              <span />
            </div>
            {visible.length === 0 && (
              <Empty>{q ? 'Żaden portfel nie pasuje do wyszukiwania.' : tab === 'in' ? 'Żaden bot nie jest teraz zalogowany na pump.fun.' : 'Wszystkie boty są zalogowane.'}</Empty>
            )}
            {visible.map((r) => {
              const src = sources[r.address.toLowerCase()];
              const [roleLabel, roleTone] = ROLE_BADGE[r.role];
              const isBot = r.role === 'active' || r.role === 'reserve';
              const loginState = loginMap.get(r.address)?.status.state;
              const needsLogin = isBot && loginState !== 'logged_in' && loginState !== 'closed' && loginState !== 'verification';
              return (
                <div key={r.key} className={`co-w-row${r.role === 'active' ? ' bot-active' : ''}`}>
                  <div className="co-w-id">
                    <span className="bot-avatar">
                      {r.name.slice(0, 1).toUpperCase()}
                      {src && (
                        <span className="bot-avatar-src">
                          <SourceIcon id={src} size={16} />
                        </span>
                      )}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div className="co-w-name" title={r.name}>{r.name}</div>
                      <div style={{ marginTop: 4 }}>
                        <Badge tone={roleTone}>{roleLabel}</Badge>
                      </div>
                    </div>
                  </div>
                  <div className="co-w-addr">
                    <ExtLink className="mono" href={addressUrl('solana', r.address, 'address')} title={`${r.address} — otwiera się w eksploratorze`}>
                      {r.address}
                    </ExtLink>
                  </div>
                  <div className="co-w-login">
                    {isBot ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {loginBadge(r.address)}
                        {needsLogin && (
                          <button className="btn btn-sm btn-primary" onClick={() => onBotLogin(r.address)} title="Otwórz okno Chrome i zaloguj się na pump.fun">
                            Zaloguj
                          </button>
                        )}
                      </div>
                    ) : (
                      <span className="faint">—</span>
                    )}
                  </div>
                  <div className="co-w-bal">{r.balance !== null ? fmtSol(r.balance, false, 'SOL') : <span className="faint">—</span>}</div>
                  <div className="co-w-actions">
                    <button className="btn btn-sm" title="Kopiuj adres" onClick={() => void navigator.clipboard.writeText(r.address).then(() => toast('Skopiowano adres', 'ok'))}>
                      Kopiuj adres
                    </button>
                    <button className="btn btn-sm" title="Profil tego portfela na pump.fun" onClick={() => void openExternal(`https://pump.fun/profile/${r.address}`)}>
                      pump.fun ↗
                    </button>
                  </div>
                </div>
              );
            })}
          </>
        )}
      </div>
    </section>
  );
}