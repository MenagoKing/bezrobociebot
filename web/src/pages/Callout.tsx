import { useEffect, useMemo, useState } from 'react';
import { SOLANA, type AccountInfo, type CalloutTemplate, type Position, type TokenInfo } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { addressUrl, chainName } from '../chains.ts';
import { ExtLink } from '../components/ExtLink.tsx';
import { ActionButton, Badge, ConfirmModal, Empty, Modal, PageHeader, PageIcons, Panel } from '../components/ui.tsx';
import { fmtSol, shortAddr } from '../format.ts';
import { buildRows, loadNames, loadSources, SourceIcon } from './Account.tsx';
import { openExternal } from '../openExternal.ts';
import { toast, useStore } from '../store.ts';

/**
 * Zakładka Callout: tekst piszesz sam (albo bierzesz z własnego szablonu), panel podstawia dane tokena,
 * kopiuje tekst i otwiera stronę tokena w przeglądarce. Publikujesz ręcznie, z konta zalogowanego w przeglądarce.
 */

const DRAFT_KEY = 'soldesk.callout.draft';
/** Ile szablonów widać na zwiniętej liście. */
const COLLAPSED_COUNT = 3;

/** Zmienne w szablonach — podstawiane danymi tokena przy „Użyj”. */
const VARS: [string, string][] = [
  ['ticker', 'symbol z $, np. $BAN'],
  ['name', 'nazwa tokena'],
  ['ca', 'adres kontraktu'],
  ['price', 'aktualna cena (USD)'],
  ['mcap', 'kapitalizacja (USD)'],
  ['entry_price', 'Twoja średnia cena wejścia'],
  ['pnl_pct', 'wynik otwartych pozycji w %'],
];

// tekst calloutu jest po angielsku — liczby w formacie en-US, nie pl-PL
function usdPrice(v: number | null): string | null {
  if (v === null || !Number.isFinite(v) || v <= 0) return null;
  if (v >= 1) return `$${v.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
  const zeros = Math.max(0, -Math.floor(Math.log10(v)) - 1);
  return `$${v.toFixed(Math.min(14, zeros + 4))}`;
}
function usdCompact(v: number | null): string | null {
  if (v === null || !Number.isFinite(v) || v <= 0) return null;
  return `$${new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v)}`;
}
function pct(v: number | null): string | null {
  if (v === null || !Number.isFinite(v)) return null;
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
}

function looksLikeAddress(q: string): boolean {
  return /0x[0-9a-fA-F]{40}/.test(q) || /[1-9A-HJ-NP-Za-km-z]{32,44}/.test(q);
}

/** Wartości zmiennych dla tokena; pozycje i cena na żywo tylko dla tokena bieżącej sesji. */
function variableValues(token: TokenInfo | null, live: { priceUsd: number | null; positions: Position[] } | null): Record<string, string | null> {
  if (!token) return Object.fromEntries(VARS.map(([k]) => [k, null]));
  const price = live?.priceUsd ?? token.priceUsd;
  const mcap = token.marketCapUsd > 0 && token.priceUsd > 0 ? token.marketCapUsd * (price / token.priceUsd) : null;
  const open = live?.positions.filter((p) => p.status === 'open') ?? [];
  const amount = open.reduce((a, p) => a + p.amount, 0);
  const cost = open.reduce((a, p) => a + p.costSol, 0);
  const entry = amount > 0 ? open.reduce((a, p) => a + p.entryPriceUsd * p.amount, 0) / amount : null;
  const pnl = cost > 0 && open.every((p) => p.unrealizedPnlSol !== undefined) ? (open.reduce((a, p) => a + (p.unrealizedPnlSol ?? 0), 0) / cost) * 100 : null;
  return {
    ticker: token.symbol ? `$${token.symbol}` : null,
    name: token.name || null,
    ca: token.address,
    price: usdPrice(price),
    mcap: usdCompact(mcap),
    entry_price: usdPrice(entry),
    pnl_pct: pct(pnl),
  };
}

function fill(text: string, values: Record<string, string | null>): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const out = text.replace(/\{(\w+)\}/g, (m, key: string) => {
    if (!(key in values)) return m; // nieznana zmienna zostaje bez zmian
    const v = values[key];
    if (v === null || v === undefined) {
      missing.add(key);
      return '?';
    }
    return v;
  });
  return { text: out, missing: [...missing] };
}

export function Callout() {
  const sessionToken = useStore((s) => s.token);
  const snapshot = useStore((s) => s.market.snapshot);
  const positions = useStore((s) => s.positions);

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
  const values = useMemo(() => variableValues(token, isSessionToken ? { priceUsd: snapshot?.priceUsd ?? null, positions } : null), [token, isSessionToken, snapshot?.priceUsd, positions]);

  // szkic zostaje po przełączeniu zakładki
  const [draft, setDraft] = useState(() => localStorage.getItem(DRAFT_KEY) ?? '');
  useEffect(() => localStorage.setItem(DRAFT_KEY, draft), [draft]);
  // szablon trafia do pola już z danymi tokena — w polu jest dokładnie to, co zostanie skopiowane
  const applyTemplate = (body: string) => {
    const filled = fill(body, values);
    setDraft(filled.text);
    if (filled.missing.length) toast(`Brak danych dla: ${filled.missing.map((k) => `{${k}}`).join(', ')} — w tekście jest „?”, popraw ręcznie`, 'warn', 7000);
  };

  const hasText = draft.trim().length > 0;

  const copy = async () => {
    await navigator.clipboard.writeText(draft);
    toast('Skopiowano tekst calloutu', 'ok');
  };
  // pump.fun nie ma adresu, który otwiera okno nowego calloutu (to okienko po kliknięciu „Create → Callout”),
  // więc otwieramy stronę tokena (albo główną) z tekstem w schowku
  const openPump = async () => {
    await navigator.clipboard.writeText(draft);
    await openExternal(token?.chain === SOLANA ? `https://pump.fun/coin/${token.address}` : 'https://pump.fun/');
    toast('Tekst skopiowany. Na pump.fun kliknij Create (+) → Callout, wybierz token i wklej tekst (Ctrl+V).', 'ok', 10000);
  };

  // własne szablony
  const [templates, setTemplates] = useState<CalloutTemplate[] | null>(null);
  const [editing, setEditing] = useState<Partial<CalloutTemplate> | null>(null);
  const [deleting, setDeleting] = useState<CalloutTemplate | null>(null);
  const reload = () =>
    api
      .get<CalloutTemplate[]>('/api/callout-templates')
      .then(setTemplates)
      .catch((e) => toast((e as Error).message, 'error'));
  useEffect(() => void reload(), []);

  // losowy szablon — inny niż ostatnio wylosowany, jeśli jest z czego wybierać
  const [lastRandom, setLastRandom] = useState<number | null>(null);
  // lista zwinięta do kilku szablonów, rozwijana strzałką
  const [expanded, setExpanded] = useState(false);
  const collapsible = (templates?.length ?? 0) > COLLAPSED_COUNT;
  const randomTemplate = () => {
    if (!templates?.length) return;
    const pool = templates.length > 1 ? templates.filter((t) => t.id !== lastRandom) : templates;
    const pick = pool[Math.floor(Math.random() * pool.length)]!;
    setLastRandom(pick.id);
    applyTemplate(pick.body);
  };
  const saveDraft = async () => {
    await api.post('/api/callout-templates', { body: draft });
    toast('Zapisano jako szablon', 'ok');
    await reload();
  };

  return (
    <div className="big-ui">
      <PageHeader icon={PageIcons.megaphone} title="Callout" desc="Napisz tekst albo weź go ze swoich szablonów, skopiuj i opublikuj sam na pump.fun." />

      <Panel title="Token">
        <div className="col">
          <label className="field">
            <span className="field-label">CA albo link tokena {sessionToken && <span className="faint">(puste = token bieżącej sesji)</span>}</span>
            <input className="mono" value={manual} onChange={(e) => setManual(e.target.value)} placeholder={sessionToken ? sessionToken.address : 'np. link z pump.fun albo adres kontraktu'} spellCheck={false} />
          </label>
          {resolving && <div className="muted small">Szukam tokena…</div>}
          {tokenError && <div className="err-box small">{tokenError}</div>}
          {token && (
            <div className="row">
              {token.imageUrl && <img src={token.imageUrl} alt="" style={{ width: 36, height: 36, borderRadius: '50%' }} />}
              <div>
                <b>{token.name}</b> <span className="muted">({token.symbol})</span> <span className="badge b-cyan">{chainName(token.chain)}</span>
                <div className="mono small faint" title={token.address}>
                  {shortAddr(token.address, 8)} · {isSessionToken ? 'token bieżącej sesji' : 'wpisany ręcznie'}
                </div>
              </div>
            </div>
          )}
        </div>
      </Panel>

      <Panel
        title="Tekst calloutu"
        actions={
          <>
            <button className="btn btn-sm" onClick={randomTemplate} disabled={!templates?.length} title="Wstawia losowy szablon z listy poniżej">
              🎲 Losuj z szablonów
            </button>
            <ActionButton className="btn-sm" onClick={saveDraft} disabled={!hasText}>
              Zapisz jako szablon
            </ActionButton>
            <button className="btn btn-ghost btn-sm" onClick={() => setDraft('')} disabled={!draft}>
              Wyczyść
            </button>
          </>
        }
      >
        <div className="col">
          <textarea rows={5} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Wpisz własny tekst albo wybierz szablon poniżej." maxLength={2000} />
          <div className="row">
            <ActionButton className="btn-primary" onClick={copy} disabled={!hasText}>
              Kopiuj
            </ActionButton>
            <ActionButton className="btn-green" onClick={openPump} disabled={!hasText} title="Kopiuje tekst i otwiera pump.fun w Twojej przeglądarce">
              Kopiuj i otwórz pump.fun ↗
            </ActionButton>
            <span className="grow" />
            <span className="faint small">{draft.length} znaków</span>
          </div>
        </div>
      </Panel>

      <div className="grid g2" style={{ alignItems: 'start' }}>
        <Panel
          title={`Moje szablony (${templates?.length ?? 0})`}
          actions={
            <button className="btn btn-sm" onClick={() => setEditing({ body: '' })}>
              + Nowy szablon
            </button>
          }
          flush
        >
          <div className={`tpl-list ${collapsible && !expanded ? 'collapsed' : ''}`}>
            {templates === null ? (
              <Empty>Ładowanie…</Empty>
            ) : (
              (collapsible && !expanded ? templates.slice(0, COLLAPSED_COUNT) : templates).map((t) => (
                <TemplateRow key={t.id} body={t.body} onUse={() => applyTemplate(t.body)} onEdit={() => setEditing(t)} onDelete={() => setDeleting(t)} />
              ))
            )}
            {templates?.length === 0 && (
              <div className="muted small" style={{ padding: '12px 14px' }}>
                Nie masz szablonów — „+ Nowy szablon” albo „Zapisz jako szablon” przy tekście.
              </div>
            )}
          </div>
          {collapsible && (
            <button className="tpl-toggle" onClick={() => setExpanded((v) => !v)} title={expanded ? 'Zwiń' : `Pokaż wszystkie (${templates!.length})`} aria-expanded={expanded}>
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                style={{ transform: expanded ? 'rotate(180deg)' : undefined }}
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
          )}
        </Panel>

        <WalletsPanel />
      </div>

      {editing && (
        <TemplateModal
          initial={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      )}
      {deleting && (
        <ConfirmModal
          title="Usunąć szablon?"
          confirmLabel="Usuń"
          danger
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await api.del(`/api/callout-templates/${deleting.id}`);
            toast('Usunięto szablon', 'ok');
            await reload();
          }}
        >
          <div className="tpl-body">{deleting.body}</div>
        </ConfirmModal>
      )}
    </div>
  );
}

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

/** Portfele wgrane na panel (boty + portfele handlowe) — kopiowanie adresu i profil na pump.fun. */
function WalletsPanel() {
  const wallet = useStore((s) => s.wallet);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<AccountInfo>('/api/account')
      .then(setAccount)
      .catch((e) => setError((e as Error).message));
  }, []);

  const names = useMemo(loadNames, []);
  const sources = useMemo(loadSources, []);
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
        balance: wallet.extra.find((x) => x.id === w.id)?.nativeBalance ?? null,
      });
    }
    return out.sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role));
  }, [account, names, wallet]);

  return (
    <Panel title={`Portfele w panelu (${rows.length})`} flush>
      {error ? (
        <div className="err-box small" style={{ margin: 14 }}>
          {error}
        </div>
      ) : !account ? (
        <Empty>Ładowanie…</Empty>
      ) : rows.length === 0 ? (
        <div className="muted small" style={{ padding: '12px 14px' }}>
          Brak portfeli — dodasz je w zakładce Konta.
        </div>
      ) : (
        <div>
          {rows.map((r) => {
            const src = sources[r.address.toLowerCase()];
            const [label, tone] = ROLE_BADGE[r.role];
            return (
              <div key={r.key} className={`tpl-row wallet-row${r.role === 'active' ? ' bot-active' : ''}`}>
                <span className="bot-avatar">
                  {r.name.slice(0, 1).toUpperCase()}
                  {src && (
                    <span className="bot-avatar-src">
                      <SourceIcon id={src} size={16} />
                    </span>
                  )}
                </span>
                <div className="tpl-main">
                  <div className="row" style={{ gap: 8 }}>
                    <b>{r.name}</b>
                    <Badge tone={tone}>{label}</Badge>
                  </div>
                  <div className="small">
                    <ExtLink className="mono" href={addressUrl('solana', r.address, 'address')} title={r.address}>
                      {shortAddr(r.address)}
                    </ExtLink>
                    {r.balance !== null && <span className="faint"> · {fmtSol(r.balance, false, 'SOL')}</span>}
                  </div>
                </div>
                <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                  <button className="btn btn-sm" title="Kopiuj adres" onClick={() => void navigator.clipboard.writeText(r.address).then(() => toast('Skopiowano adres', 'ok'))}>
                    Kopiuj
                  </button>
                  <button className="btn btn-sm" title="Profil tego portfela na pump.fun" onClick={() => void openExternal(`https://pump.fun/profile/${r.address}`)}>
                    pump.fun ↗
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Panel>
  );
}

function TemplateRow(props: { body: string; onUse: () => void; onEdit: () => void; onDelete: () => void }) {
  return (
    <div className="tpl-row">
      <div className="tpl-main">
        <div className="tpl-text">{props.body}</div>
      </div>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <button className="btn btn-primary btn-sm" onClick={props.onUse} title="Wstawia szablon do pola tekstu (zastępuje obecny tekst)">
          Użyj
        </button>
        <button className="btn btn-sm" onClick={props.onEdit}>
          Edytuj
        </button>
        <button className="btn btn-red btn-sm" onClick={props.onDelete} title="Usuń szablon">
          Usuń
        </button>
      </div>
    </div>
  );
}

function TemplateModal(props: { initial: Partial<CalloutTemplate>; onClose: () => void; onSaved: () => void }) {
  const [body, setBody] = useState(props.initial.body ?? '');
  const id = props.initial.id;
  return (
    <Modal
      title={id ? 'Edytuj szablon' : 'Nowy szablon'}
      onClose={props.onClose}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            Anuluj
          </button>
          <ActionButton
            className="btn-primary"
            disabled={!body.trim()}
            onClick={async () => {
              if (id) await api.put(`/api/callout-templates/${id}`, { body });
              else await api.post('/api/callout-templates', { body });
              toast('Zapisano szablon', 'ok');
              props.onSaved();
            }}
          >
            Zapisz
          </ActionButton>
        </>
      }
    >
      <div className="col">
        <label className="field">
          <span className="field-label">Treść</span>
          <textarea rows={5} value={body} onChange={(e) => setBody(e.target.value)} maxLength={2000} autoFocus />
          <span className="field-help">Możesz użyć zmiennych: {VARS.map(([k]) => `{${k}}`).join(' ')}</span>
        </label>
      </div>
    </Modal>
  );
}
