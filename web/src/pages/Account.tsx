import { useEffect, useState } from 'react';
import { type AccountInfo, type BotLogin, type TradingWallet, type WalletKind, type WalletTier } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { ActionButton, Badge, Dropdown, InfoTip, Modal, PageHeader, PageIcons, Panel } from '../components/ui.tsx';
import { fmtAgo, fmtDateTime, fmtSol, fmtUsd } from '../format.ts';
import { openExternal } from '../openExternal.ts';
import { toast, useStore } from '../store.ts';
import { addressUrl } from '../chains.ts';
import { ExtLink } from '../components/ExtLink.tsx';
import { EqualizeGmgnModal } from '../components/EqualizeGmgnModal.tsx';
import { FundFomoModal } from '../components/FundFomoModal.tsx';

const SECRET_LABEL: Record<string, [string, string]> = {
  wallet_private_key: ['Klucz prywatny portfela', 'Wymagany tylko w trybie live. Base58 albo tablica JSON (eksport z Phantom / solana-keygen). Zmiana na inny portfel: „Zmień portfel” powyżej.'],
  rpc_url: ['Prywatny URL RPC Solany', 'Opcjonalny (np. z kluczem API dostawcy). Bez niego używany jest publiczny RPC z pola wyżej. Zalecany w trybie live.'],
  evm_private_key: ['Klucz prywatny portfela EVM', 'Wymagany tylko w trybie live na sieciach EVM (np. Robinhood Chain). 64 znaki hex — eksport z MetaMask/Rabby. Adres EVM ustawi się sam. Zmiana na inny portfel: „Zmień portfel” powyżej.'],
  jupiter_api_key: ['Klucz API Jupiter', 'Wyższe limity zapytań o wymiany na Solanie. Klucz z portal.jup.ag.'],
  lifi_api_key: ['Klucz API LI.FI', 'Opcjonalny — wyższe limity zapytań o wyceny swapów na sieciach EVM.'],
};

/** Wiersz zaszyfrowanego sekretu (ustaw / podgląd / usuń) — używany też w Ustawieniach. */
export function SecretRow({ name, info, onChange }: { name: string; info: AccountInfo['secrets'][number]; onChange: (a: AccountInfo) => void }) {
  const [mode, setMode] = useState<'set' | 'reveal' | 'delete' | null>(null);
  const isWalletKey = name === 'wallet_private_key' || name === 'evm_private_key';
  const [value, setValue] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);
  const [label, help] = SECRET_LABEL[name] ?? [name, ''];
  const close = () => {
    setMode(null);
    setValue('');
    setRevealed(null);
  };
  return (
    <div className="spread" style={{ padding: '10px 0', borderBottom: '1px solid var(--line)' }}>
      <div>
        <div style={{ fontWeight: 600 }}>{label}</div>
        <div className="small faint">{help}</div>
      </div>
      <div className="row">
        {info.isSet ? <Badge tone="green" dot>zaszyfrowany · {fmtAgo(info.updatedAt)}</Badge> : <Badge tone="gray">nie ustawiony</Badge>}
        {!(isWalletKey && info.isSet) && <button className="btn btn-sm" onClick={() => setMode('set')}>{info.isSet ? 'Zmień' : 'Ustaw'}</button>}
        {info.isSet && <button className="btn btn-sm" onClick={() => setMode('reveal')}>Podgląd</button>}
        {info.isSet && (
          <button className="btn btn-sm btn-ghost" onClick={() => setMode('delete')}>
            Usuń
          </button>
        )}
      </div>
      {mode === 'set' && (
        <Modal
          title={`${info.isSet ? 'Zmień' : 'Ustaw'}: ${label}`}
          onClose={close}
          footer={
            <>
              <button className="btn" onClick={close}>Anuluj</button>
              <ActionButton
                className="btn-primary"
                disabled={!value.trim()}
                onClick={async () => {
                  onChange(await api.put<AccountInfo>(`/api/account/secrets/${name}`, { value }));
                  close();
                }}
                success="Zapisano (zaszyfrowane)"
              >
                Zapisz
              </ActionButton>
            </>
          }
        >
          <textarea className="mono" rows={3} autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} />

        </Modal>
      )}
      {mode === 'delete' && (
        <Modal
          title={`Usuń: ${label}`}
          onClose={close}
          footer={
            <>
              <button className="btn" onClick={close}>Anuluj</button>
              <ActionButton
                className="btn-red"
                onClick={async () => {
                  onChange(await api.post<AccountInfo>(`/api/account/secrets/${name}/delete`));
                  close();
                }}
                success="Usunięto"
              >
                Usuń trwale
              </ActionButton>
            </>
          }
        >
          {isWalletKey ? (
            <>
              <div className="warn-box small">
                Jeśli ten portfel został wygenerowany w aplikacji i nie masz kopii klucza, po usunięciu stracisz dostęp do środków na nim.
                Najpierw wypłać środki albo zrób kopię klucza (Podgląd → import do Phantoma).
              </div>
            </>
          ) : (
            <div className="small muted">Sekret zostanie usunięty z bazy.</div>
          )}
        </Modal>
      )}
      {mode === 'reveal' && (
        <Modal title={`Podgląd: ${label}`} onClose={close}>
          {revealed === null ? (
            <>
              <div className="warn-box small">Wartość pojawi się na ekranie. Upewnij się, że nikt nie patrzy.</div>
              <ActionButton
                className="btn-primary"
                onClick={async () => setRevealed((await api.post<{ value: string }>(`/api/account/secrets/${name}/reveal`)).value)}
              >
                Pokaż
              </ActionButton>
            </>
          ) : (
            <>
              <textarea className="mono" rows={3} readOnly value={revealed} />
              <div className="warn-text small">Nie udostępniaj tej wartości nikomu. Zamknij okno po użyciu.</div>
            </>
          )}
        </Modal>
      )}
    </div>
  );
}

const shortAddr = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

// ---------------------------------------------------------------------------
// Nazwy i platformy portfeli (kopia z serwera w localStorage)
// ---------------------------------------------------------------------------

const NAMES_KEY = 'soldesk.botNames';

export function loadNames(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(NAMES_KEY) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

const SOURCES_KEY = 'soldesk.botSources';
const META_IMPORTED_KEY = 'soldesk.walletMetaImported';

/**
 * Nazwy i platformy portfeli trzyma serwer; localStorage to kopia do odczytu synchronicznego.
 * localStorage jest osobny dla każdego adresu panelu, więc wpisy sprzed przeniesienia wysyłamy raz z każdej przeglądarki/adresu.
 */
export async function syncWalletMeta(acc: AccountInfo): Promise<AccountInfo> {
  if (localStorage.getItem(META_IMPORTED_KEY) !== '1') {
    const names = loadNames();
    const sources = loadSources();
    if (Object.keys(names).length || Object.keys(sources).length) {
      acc = await api.post<AccountInfo>('/api/account/wallet-meta/import', { names, sources });
    }
    localStorage.setItem(META_IMPORTED_KEY, '1');
  }
  localStorage.setItem(NAMES_KEY, JSON.stringify(acc.walletNames ?? {}));
  localStorage.setItem(SOURCES_KEY, JSON.stringify(acc.walletSources ?? {}));
  return acc;
}

/** Skąd pochodzi portfel bota — do wyboru przy imporcie; logo z samej strony (bez sieci: monogram). */
export const BOT_SOURCES = [
  { id: 'pumpfun', label: 'Pump.fun', mono: 'P', color: '#53d769', logo: 'https://pump.fun/logo.png', site: 'https://pump.fun/' },
  { id: 'gmgn', label: 'GMGN', mono: 'G', color: '#6be675', logo: 'https://gmgn.ai/static/logo.png', site: 'https://gmgn.ai/?chain=sol' },
  { id: 'fomo', label: 'FOMO', mono: 'F', color: '#ff6b3d', logo: 'https://fomo.family/apple-touch-icon.png', site: 'https://fomo.family/' },
] as const;
/** Źródła z wcześniejszych wersji — nie do wyboru, ale boty już tak oznaczone dalej je pokazują. */
const LEGACY_SOURCES = [
  { id: 'phantom', label: 'Phantom', mono: 'Ph', color: '#ab9ff2' },
  { id: 'solflare', label: 'Solflare', mono: 'S', color: '#fc8f3b' },
  { id: 'backpack', label: 'Backpack', mono: 'B', color: '#e33e3f' },
  { id: 'photon', label: 'Photon', mono: 'Pt', color: '#6c8cff' },
  { id: 'bullx', label: 'BullX', mono: 'Bx', color: '#f5c542' },
  { id: 'axiom', label: 'Axiom', mono: 'A', color: '#e8e8e8' },
  { id: 'trojan', label: 'Trojan', mono: 'T', color: '#3fb6f5' },
  { id: 'other', label: 'Inne', mono: '?', color: '#7f8b9c' },
] as const;
type BotSourceId = (typeof BOT_SOURCES)[number]['id'] | (typeof LEGACY_SOURCES)[number]['id'] | 'soldesk';
const APP_SOURCE = { id: 'soldesk', label: 'Utworzony w aplikacji', mono: 'SD', color: '#d6b25e' } as const;
type SourceMeta = { id: string; label: string; mono: string; color: string; logo?: string };

export function sourceInfo(id: string | undefined) {
  const all: readonly SourceMeta[] = [...BOT_SOURCES, ...LEGACY_SOURCES, APP_SOURCE];
  return all.find((s) => s.id === id) ?? null;
}

export function loadSources(): Record<string, BotSourceId> {
  try {
    return JSON.parse(localStorage.getItem(SOURCES_KEY) ?? '{}') as Record<string, BotSourceId>;
  } catch {
    return {};
  }
}

function saveSource(address: string, source: BotSourceId | null): void {
  const all = loadSources();
  if (source) all[address.toLowerCase()] = source;
  else delete all[address.toLowerCase()];
  localStorage.setItem(SOURCES_KEY, JSON.stringify(all));
  void api.put(`/api/account/wallet-meta/${address}`, { source }).catch((e) => toast(`Nie zapisano platformy na serwerze: ${(e as Error).message}`, 'error'));
}

/** Mała ikonka źródła (monogram w kolorze platformy). */
export function SourceIcon({ id, size = 18 }: { id: string | undefined; size?: number }) {
  const s = sourceInfo(id);
  const [broken, setBroken] = useState(false);
  if (!s) return null;
  if (s.logo && !broken) return <img className="src-logo" src={s.logo} alt={s.label} title={s.label} width={size} height={size} referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  return (
    <span className="src-ico" title={s.label} style={{ width: size, height: size, fontSize: size * 0.48, color: s.color, borderColor: s.color, background: `${s.color}22` }}>
      {s.mono}
    </span>
  );
}

/** Krótka podpowiedź, skąd wziąć klucz — zależnie od wybranej platformy. */
function KeyHint({ origin }: { origin: string | null }) {
  const s = sourceInfo(origin ?? undefined);
  const where = s && BOT_SOURCES.some((b) => b.id === s.id) ? `${s.label}: ustawienia portfela → Export private key.` : 'Wybierz platformę powyżej.';
  return (
    <>
      {where} Wklej klucz, nie adres ani frazę 12/24 słów.
    </>
  );
}

/** Podpowiedź dla portfela EVM (BNB i inne sieci) — tu, w odróżnieniu od Solany, fraza seed jest akceptowana. */
function EvmKeyHint() {
  return <>Wklej klucz prywatny (0x… 64 znaki hex) albo frazę seed (12 lub 24 słowa) — nie adres portfela.</>;
}

/** Siatka wyboru źródła portfela (import istniejącego bota / edycja). */
function SourcePicker({ value, onChange }: { value: BotSourceId | null; onChange: (v: BotSourceId) => void }) {
  return (
    <div className="src-grid" role="radiogroup" aria-label="Skąd jest ten portfel">
      {BOT_SOURCES.map((s) => (
        <button key={s.id} type="button" role="radio" aria-checked={value === s.id} className={`src-opt${value === s.id ? ' on' : ''}`} style={{ '--src-color': s.color } as React.CSSProperties} onClick={() => onChange(s.id)}>
          <SourceIcon id={s.id} size={40} />
          <span>{s.label}</span>
          {value === s.id && <span className="src-check">✓</span>}
        </button>
      ))}
    </div>
  );
}

/** Logowanie na platformie portfelem bota: klucz do Phantoma (import), potem „Connect wallet” na stronie. */
const PHANTOM_KEY = 'soldesk.phantomImported';
function phantomImported(address: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(PHANTOM_KEY) ?? '[]') as string[]).includes(address);
  } catch {
    return false;
  }
}
function markPhantomImported(address: string): void {
  if (phantomImported(address)) return;
  let list: string[] = [];
  try {
    list = JSON.parse(localStorage.getItem(PHANTOM_KEY) ?? '[]') as string[];
  } catch {
    /* uszkodzony wpis — zaczynamy od nowa */
  }
  localStorage.setItem(PHANTOM_KEY, JSON.stringify([...list, address]));
}
/** Platforma, na którą prowadzi „Zaloguj” — źródło bota, a gdy inne/nieustawione: pierwsza z dostępnych dla tej sieci. */
function loginSite(source: string | undefined) {
  return BOT_SOURCES.find((s) => s.id === source) ?? BOT_SOURCES[0];
}
function openLogin(source: string | undefined, address: string): void {
  const site = loginSite(source);
  void openExternal(site.site);
  toast(`Otwieram ${site.label}. W Phantomie wybierz konto ${shortAddr(address)}, potem na stronie: Log in → Phantom.`, 'ok', 9000);
}

/**
 * Jedno kliknięcie: otwiera platformę bota. Za pierwszym razem (bot jeszcze nie w Phantomie) pokazuje
 * okno z importem klucza; Shift+klik zawsze otwiera to okno (np. zmiana platformy).
 */
function LoginButton(props: { source: string | undefined; address: string; onSetup: () => void }) {
  const site = loginSite(props.source);
  return (
    <button
      className="btn btn-sm btn-login"
      title={`Otwórz ${site.label} i zaloguj się tym portfelem przez Phantom (Shift+klik: import / inna platforma)`}
      onClick={(e) => (e.shiftKey || !phantomImported(props.address) ? props.onSetup() : openLogin(props.source, props.address))}
    >
      <SourceIcon id={site.id} size={16} />
      Zaloguj ↗
    </button>
  );
}

function PhantomLoginModal(props: { name: string; address: string; source: string | undefined; revealUrl: string; onClose: () => void }) {
  const preset = BOT_SOURCES.find((s) => s.id === props.source)?.id ?? 'pumpfun';
  const [platform, setPlatform] = useState<(typeof BOT_SOURCES)[number]['id']>(preset);
  const [copied, setCopied] = useState(false);
  const site = BOT_SOURCES.find((s) => s.id === platform)!;

  const copyKey = async () => {
    const { value } = await api.post<{ value: string }>(props.revealUrl);
    await navigator.clipboard.writeText(value);
    setCopied(true);
    toast('Klucz w schowku — wklej go w Phantomie. Schowek wyczyszczę za 60 s.', 'ok', 8000);
    // klucz nie powinien zostać w schowku na dłużej
    setTimeout(() => void navigator.clipboard.writeText('').catch(() => undefined), 60_000);
  };

  return (
    <Modal title={`Zaloguj przez Phantom — ${props.name}`} onClose={props.onClose}>
      <ol className="steps">
        <li>
          <b>Skopiuj klucz bota</b>
          <div className="row" style={{ gap: 8, marginTop: 6 }}>
            <ActionButton className={copied ? 'btn-sm' : 'btn-sm btn-primary'} onClick={copyKey}>
              {copied ? 'Skopiowano ✓ — kopiuj ponownie' : 'Kopiuj klucz prywatny'}
            </ActionButton>
          </div>
        </li>
        <li>
          <b>Dodaj go do Phantoma</b>
          <div className="small muted">Phantom → menu kont (lewy górny róg) → Add / Connect Wallet → Import Private Key → wklej klucz (Ctrl+V). Robisz to raz na bota — potem „Zaloguj ↗” od razu otwiera stronę.</div>
        </li>
        <li>
          <b>Zaloguj się na platformie</b>
          <div className="src-grid" style={{ marginTop: 8 }}>
            {BOT_SOURCES.map((s) => (
              <button key={s.id} type="button" className={`src-opt${platform === s.id ? ' on' : ''}`} style={{ '--src-color': s.color } as React.CSSProperties} onClick={() => setPlatform(s.id)}>
                <SourceIcon id={s.id} size={32} />
                <span>{s.label}</span>
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <button
              className="btn btn-sm btn-green"
              onClick={() => {
                markPhantomImported(props.address);
                openLogin(site.id, props.address);
                props.onClose();
              }}
            >
              Otwórz {site.label} ↗
            </button>
          </div>
          <div className="small muted" style={{ marginTop: 6 }}>
            Na stronie: Connect / Log in → Phantom → wybierz w Phantomie konto o adresie <span className="mono">{shortAddr(props.address)}</span>.
          </div>
        </li>
      </ol>
      <div className="warn-text small">Klucz daje pełny dostęp do środków bota — wklejaj go tylko w Phantomie, nigdy na stronie.</div>
    </Modal>
  );
}

/** Login i hasło do pump.fun przypisane do bota: ustawienie, zmiana, podgląd hasła, usunięcie. */
function BotLoginModal(props: { address: string; title: string; current: BotLogin | null; onChange: (a: AccountInfo) => void; onClose: () => void }) {
  const { address, current } = props;
  const [login, setLogin] = useState(current?.login ?? '');
  const [password, setPassword] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const url = `/api/account/bot-logins/${address}`;

  const save = async () => {
    props.onChange(await api.put<AccountInfo>(url, { login: login.trim(), ...(password ? { password } : {}) }));
    toast('Zapisano logowanie pump.fun', 'ok');
    props.onClose();
  };
  const remove = async () => {
    props.onChange(await api.post<AccountInfo>(`${url}/delete`));
    toast('Usunięto logowanie pump.fun', 'ok');
    props.onClose();
  };

  return (
    <Modal
      title={`pump.fun — ${props.title}`}
      onClose={props.onClose}
      footer={
        <>
          {current &&
            (confirmDelete ? (
              <ActionButton className="btn-red" onClick={remove}>
                Na pewno usuń
              </ActionButton>
            ) : (
              <button className="btn btn-ghost" onClick={() => setConfirmDelete(true)}>
                Usuń logowanie
              </button>
            ))}
          <span className="grow" />
          <button className="btn" onClick={props.onClose}>
            Anuluj
          </button>
          <ActionButton className="btn-primary" disabled={!login.trim()} onClick={save}>
            Zapisz
          </ActionButton>
        </>
      }
    >
      <label className="field">
        <span className="field-label">Login / e-mail</span>
        <input autoFocus autoComplete="off" spellCheck={false} value={login} onChange={(e) => setLogin(e.target.value)} />
      </label>
      <label className="field">
        <span className="field-label">Hasło</span>
        <input
          type="password"
          autoComplete="new-password"
          placeholder={current?.hasPassword ? 'bez zmian — wpisz, żeby zmienić' : ''}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {current?.hasPassword &&
        (revealed === null ? (
          <div>
            <ActionButton className="btn-sm" onClick={async () => setRevealed((await api.post<{ login: string; password: string }>(`${url}/reveal`)).password)}>
              Pokaż zapisane hasło
            </ActionButton>
          </div>
        ) : (
          <div className="row" style={{ gap: 6 }}>
            <input className="mono grow" readOnly value={revealed} />
            <button className="btn btn-sm" onClick={() => void navigator.clipboard.writeText(revealed).then(() => toast('Skopiowano hasło', 'ok'))}>
              Kopiuj
            </button>
          </div>
        ))}
      {current && <div className="muted">Ostatnia zmiana: {fmtDateTime(current.updatedAt)}</div>}
    </Modal>
  );
}

/** Sortowanie listy portfeli handlowych (wybór zapamiętany w przeglądarce). */
type WalletSort = 'added' | 'name' | 'balance-desc' | 'balance-asc' | 'enabled' | 'platform';
const WALLET_SORTS: { value: WalletSort; label: string }[] = [
  { value: 'added', label: 'Kolejność dodania' },
  { value: 'name', label: 'Nazwa A–Z' },
  { value: 'balance-desc', label: 'Saldo: najwyższe' },
  { value: 'balance-asc', label: 'Saldo: najniższe' },
  { value: 'enabled', label: 'Włączone najpierw' },
  { value: 'platform', label: 'Platforma' },
];
const WALLET_SORT_KEY = 'soldesk.walletSort';
/** Saldo w dolarach (domyślnie) albo w walucie sieci — ten sam wybór co w panelu kont w zakładce Callout. */
type BalanceUnit = 'usd' | 'native';
const BALANCE_UNIT_KEY = 'soldesk.callout.balanceUnit';
const loadUnit = (): BalanceUnit => (localStorage.getItem(BALANCE_UNIT_KEY) === 'native' ? 'native' : 'usd');
function loadWalletSort(): WalletSort {
  const v = localStorage.getItem(WALLET_SORT_KEY);
  return WALLET_SORTS.some((o) => o.value === v) ? (v as WalletSort) : 'added';
}
const walletName = (w: TradingWallet) => w.label || `Portfel #${w.id}`;
const byName = (a: TradingWallet, b: TradingWallet) => walletName(a).localeCompare(walletName(b), 'pl', { numeric: true, sensitivity: 'base' });
/** Portfele bez znanego salda (albo platformy) zawsze na końcu; remis → kolejność dodania. */
function sortWallets(list: TradingWallet[], sort: WalletSort, balanceOf: (w: TradingWallet) => number | null, platformOf: (w: TradingWallet) => string | null): TradingWallet[] {
  const nullsLast = <T,>(a: T | null, b: T | null, cmp: (x: T, y: T) => number) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : cmp(a, b));
  const cmp: Record<WalletSort, (a: TradingWallet, b: TradingWallet) => number> = {
    added: () => 0,
    name: byName,
    'balance-desc': (a, b) => nullsLast(balanceOf(a), balanceOf(b), (x, y) => y - x),
    'balance-asc': (a, b) => nullsLast(balanceOf(a), balanceOf(b), (x, y) => x - y),
    enabled: (a, b) => Number(b.enabled) - Number(a.enabled),
    platform: (a, b) => nullsLast(platformOf(a), platformOf(b), (x, y) => x.localeCompare(y, 'pl')) || byName(a, b),
  };
  return [...list].sort((a, b) => cmp[sort](a, b) || a.id - b.id);
}

/** Wynik zamiany SOL→USDC jednego portfela (POST /api/account/fomo-usdc/:id). */
interface FomoUsdcResult {
  status: 'done' | 'skipped';
  solIn: number;
  usdcOut: number | null;
  signature: string | null;
  message: string;
}
const FOMO_USDC_MIN_KEEP = 0.005;
const FOMO_USDC_MIN_SWAP = 0.002;

/** Wynik zamiany BNB→USDC jednego portfela (POST /api/account/bnb-usdc/:id). */
interface BnbUsdcResult {
  status: 'done' | 'skipped';
  bnbIn: number;
  usdcOut: number | null;
  message: string;
}
const BNB_MIN_KEEP = 0.0005;
const BNB_MIN_SWAP = 0.0002;

/** BNB → USDC na BNB Chain (ten sam portfel) — pump.fun przyjmuje USDC przy zakupie tokenów z BNB. */
function BnbUsdcModal({ wallets, onClose, onDone, toSol = false }: { wallets: TradingWallet[]; onClose: () => void; onDone: () => Promise<unknown>; toSol?: boolean }) {
  const extra = useStore((st) => st.wallet.extra);
  const [keepInput, setKeepInput] = useState('0.001');
  const keep = Number(keepInput.replace(',', '.'));
  const keepOk = Number.isFinite(keep) && keep >= BNB_MIN_KEEP && keep <= 10;
  const balanceOf = (w: TradingWallet) => extra.find((x) => x.id === w.id)?.nativeBalance ?? null;
  const priceOf = (w: TradingWallet) => extra.find((x) => x.id === w.id)?.nativeUsd ?? 0;
  const toSwap = (w: TradingWallet) => {
    const b = balanceOf(w);
    if (b === null || !keepOk) return 0;
    const a = b - keep;
    return a >= (toSol ? 0.005 : BNB_MIN_SWAP) ? a : 0;
  };
  const [picked, setPicked] = useState<Set<number>>(() => new Set(wallets.filter((w) => toSwap(w) > 0).map((w) => w.id)));
  const [results, setResults] = useState<Record<number, { ok: boolean; text: string }>>({});
  const [running, setRunning] = useState(false);
  const chosen = wallets.filter((w) => picked.has(w.id) && toSwap(w) > 0);
  const totalBnb = chosen.reduce((a, w) => a + toSwap(w), 0);
  const totalUsd = chosen.reduce((a, w) => a + toSwap(w) * priceOf(w), 0);
  const run = async () => {
    setRunning(true);
    let done = 0;
    let usdc = 0;
    try {
      for (const [i, w] of chosen.entries()) {
        if (i > 0) await new Promise((r) => setTimeout(r, 2500));
        try {
          const r = await api.post<BnbUsdcResult & { solOutMin?: number | null }>(`/api/account/${toSol ? 'bnb-sol' : 'bnb-usdc'}/${w.id}`, { keepBnb: keep });
          if (r.status === 'done') {
            done++;
            usdc += (toSol ? r.solOutMin : r.usdcOut) ?? 0;
          }
          const okText = toSol ? `✓ wysłano, dotrze min. ${(r.solOutMin ?? 0).toFixed(4)} SOL` : `✓ ${(r.usdcOut ?? 0).toFixed(2)} USDC`;
          setResults((p) => ({ ...p, [w.id]: { ok: r.status === 'done', text: r.status === 'done' ? okText : `pominięty — ${r.message.replace(/^[^:]*:\s*/, '')}` } }));
        } catch (err) {
          const msg = (err as Error).message;
          setResults((p) => ({ ...p, [w.id]: { ok: false, text: `błąd: ${msg}` } }));
          if (/LIVE_TRADING_ENABLED|sesję live/.test(msg)) break;
        }
      }
    } finally {
      setRunning(false);
      toast(toSol ? `Wysłano z ${done} portfeli — na portfele Solany dotrze razem min. ${usdc.toFixed(4)} SOL (zwykle 1–5 min)` : `Zamieniono na ${done} portfelach — razem ${usdc.toFixed(2)} USDC (BNB Chain)`, done ? 'ok' : 'info', 10000);
      void onDone();
    }
  };
  return (
    <Modal
      title={toSol ? 'Zamień BNB → SOL (pump.fun)' : 'Zamień BNB → USDC (BNB Chain)'}
      wide
      onClose={() => !running && onClose()}
      footer={
        <>
          <button className="btn" disabled={running} onClick={onClose}>
            Zamknij
          </button>
          <ActionButton className="btn-primary" disabled={running || !keepOk || chosen.length === 0} onClick={run}>
            {running ? 'Zamieniam…' : `Zamień ${fmtSol(totalBnb, false, 'BNB')}${totalUsd > 0 ? ` (≈ ${fmtUsd(totalUsd)})` : ''} na ${toSol ? 'SOL' : 'USDC'} — ${chosen.length} portf.`}
          </ActionButton>
        </>
      }
    >
      <div className="small muted" style={{ marginBottom: 10 }}>
        {toSol
          ? 'BNB z portfela BNB konta idzie mostem LI.FI jako SOL na portfel Solany tego samego konta (z niego pump.fun płaci za pozycje pod callout). Most bierze opłatę (zwykle $0.30–1 od przelewu), SOL dociera po 1–5 min. Minimum 0,005 BNB na portfel. To prawdziwa transakcja.'
          : 'BNB z portfela zamienia się na USDC na tym samym portfelu (BNB Chain), przez LI.FI — jak transakcje bota. To prawdziwa transakcja.'}
      </div>
      <div className="row" style={{ gap: 8, marginBottom: 10 }}>
        <label className="muted" htmlFor="bnb-keep">
          Zostaw na każdym portfelu
        </label>
        <input id="bnb-keep" style={{ width: 90 }} value={keepInput} disabled={running} onChange={(e) => setKeepInput(e.target.value)} />
        <span className="muted">BNB na opłaty sieci</span>
        {!keepOk && <span className="warn-text">min. {BNB_MIN_KEEP} BNB</span>}
      </div>
      <div className="table-wrap" style={{ maxHeight: 360 }}>
        <table>
          <thead>
            <tr>
              <th />
              <th>Konto</th>
              <th className="num">Saldo</th>
              <th className="num">Do zamiany</th>
              <th>Wynik</th>
            </tr>
          </thead>
          <tbody>
            {wallets.map((w) => {
              const amount = toSwap(w);
              const res = results[w.id];
              return (
                <tr key={w.id}>
                  <td>
                    <input
                      type="checkbox"
                      checked={picked.has(w.id) && amount > 0}
                      disabled={running || amount === 0}
                      onChange={() =>
                        setPicked((prev) => {
                          const n = new Set(prev);
                          if (n.has(w.id)) n.delete(w.id);
                          else n.add(w.id);
                          return n;
                        })
                      }
                      aria-label={`Zamień na ${walletName(w)}`}
                    />
                  </td>
                  <td>{walletName(w)}</td>
                  <td className="num mono">{fmtSol(balanceOf(w), false, 'BNB')}</td>
                  <td className="num mono">{amount > 0 ? fmtSol(amount, false, 'BNB') : <span className="muted">—</span>}</td>
                  <td className={res ? (res.ok ? 'pos' : 'warn-text') : 'muted'}>{res?.text ?? ''}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

/**
 * Rozdzielenie BNB: z wybranych portfeli BNB (źródła) na portfele BNB kont pump.fun (cele), tak żeby każdy cel miał
 * co najmniej „dopełnij do” BNB — na handel w sesji na tokenie z BNB Chain. Przelewy po kolei, przez /api/account/send-gas
 * (tylko między portfelami bota, do 0,01 BNB na przelew). Uruchamia człowiek.
 */
function SpreadBnbModal({ wallets, platformOf, onClose, onDone }: { wallets: TradingWallet[]; platformOf: (w: TradingWallet) => string | undefined; onClose: () => void; onDone: () => Promise<unknown> }) {
  const extra = useStore((st) => st.wallet.extra);
  const balanceOf = (w: TradingWallet) => extra.find((x) => x.id === w.id)?.nativeBalance ?? null;
  const price = extra.find((x) => x.kind === 'evm' && x.nativeUsd)?.nativeUsd ?? 0;
  const GAS = 0.00003; // gaz jednego przelewu BNB (z zapasem)
  const [targetInput, setTargetInput] = useState('0.004');
  const [keepInput, setKeepInput] = useState('0.022');
  const target = Number(targetInput.replace(',', '.'));
  const keep = Number(keepInput.replace(',', '.'));
  const inputsOk = Number.isFinite(target) && target > 0 && target <= 0.01 && Number.isFinite(keep) && keep >= 0.002;
  const evm = wallets.filter((w) => w.kind === 'evm' && w.enabled);
  const targets = evm.filter((w) => platformOf(w) === 'pumpfun');
  const sources = evm.filter((w) => platformOf(w) !== 'pumpfun').sort((a, b) => (balanceOf(b) ?? 0) - (balanceOf(a) ?? 0));
  const needOf = (w: TradingWallet) => {
    const b = balanceOf(w);
    if (b === null || !inputsOk) return 0;
    const n = target - b;
    return n >= 0.0005 ? Math.round(n * 1e6) / 1e6 : 0;
  };
  const spareOf = (w: TradingWallet) => {
    const b = balanceOf(w);
    return b === null || !inputsOk ? 0 : Math.max(0, b - keep);
  };
  const totalNeed = targets.reduce((a, w) => a + needOf(w) + GAS, 0);
  // domyślnie: najbogatsze źródła po kolei, aż pokryją całość
  const [picked, setPicked] = useState<Set<number>>(() => {
    const out = new Set<number>();
    let acc = 0;
    for (const w of sources) {
      if (acc >= totalNeed) break;
      const sp = spareOf(w);
      if (sp > 0.001) {
        out.add(w.id);
        acc += sp;
      }
    }
    return out;
  });
  const chosen = sources.filter((w) => picked.has(w.id) && spareOf(w) > 0);
  const totalSpare = chosen.reduce((a, w) => a + spareOf(w), 0);
  const [results, setResults] = useState<Record<number, { ok: boolean; text: string }>>({});
  const [running, setRunning] = useState(false);
  const run = async () => {
    setRunning(true);
    const left = new Map(chosen.map((w) => [w.id, spareOf(w)] as const));
    let sent = 0;
    let n = 0;
    try {
      for (const t of targets) {
        const amount = needOf(t);
        if (amount <= 0) continue;
        const src = chosen.find((w) => (left.get(w.id) ?? 0) >= amount + GAS);
        if (!src) {
          setResults((p) => ({ ...p, [t.id]: { ok: false, text: 'brak źródła z wystarczającym BNB' } }));
          continue;
        }
        if (n > 0) await new Promise((r) => setTimeout(r, 1500));
        try {
          await api.post<{ tx: string }>('/api/account/send-gas', { fromWalletId: src.id, toWalletId: t.id, chain: 'bsc', amount });
          left.set(src.id, (left.get(src.id) ?? 0) - amount - GAS);
          sent += amount;
          n++;
          setResults((p) => ({ ...p, [t.id]: { ok: true, text: `✓ +${amount.toFixed(4)} BNB z ${walletName(src)}` } }));
        } catch (err) {
          const msg = (err as Error).message;
          setResults((p) => ({ ...p, [t.id]: { ok: false, text: `błąd: ${msg}` } }));
          if (/sesj/.test(msg)) break;
        }
      }
    } finally {
      setRunning(false);
      toast(`Rozesłano ${sent.toFixed(4)} BNB na ${n} portfeli pump.fun`, n ? 'ok' : 'info', 10000);
      void onDone();
    }
  };
  const missing = targets.filter((w) => needOf(w) > 0).length;
  return (
    <Modal
      title="Rozdziel BNB na konta pump.fun"
      wide
      onClose={() => !running && onClose()}
      footer={
        <>
          <button className="btn" disabled={running} onClick={onClose}>
            Zamknij
          </button>
          <ActionButton className="btn-primary" disabled={running || !inputsOk || missing === 0 || totalSpare + 1e-9 < totalNeed} onClick={run}>
            {running ? 'Rozsyłam…' : `Roześlij ${fmtSol(totalNeed, false, 'BNB')}${price > 0 ? ` (≈ ${fmtUsd(totalNeed * price)})` : ''} na ${missing} portf.`}
          </ActionButton>
        </>
      }
    >
      <div className="small muted" style={{ marginBottom: 10 }}>
        Przelewa BNB z zaznaczonych portfeli (źródła) na portfele BNB kont pump.fun, żeby każdy miał co najmniej „dopełnij do” — na handel w sesji na tokenie z BNB Chain. Źródło oddaje tylko to, co ma ponad „zostaw na źródle”. Każdy przelew to osobna, prawdziwa transakcja (gaz ok. 0,00002 BNB). Nie działa w trakcie sesji live.
      </div>
      <div className="row" style={{ gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
        <label className="muted" htmlFor="spread-target">Dopełnij każde konto pump.fun do</label>
        <input id="spread-target" style={{ width: 80 }} value={targetInput} disabled={running} onChange={(e) => setTargetInput(e.target.value)} />
        <span className="muted">BNB · zostaw na źródle</span>
        <input id="spread-keep" style={{ width: 80 }} value={keepInput} disabled={running} onChange={(e) => setKeepInput(e.target.value)} />
        <span className="muted">BNB</span>
        {!inputsOk && <span className="warn-text">dopełnij do: 0–0,01 BNB, zostaw: min. 0,002</span>}
      </div>
      <div className="small" style={{ marginBottom: 6 }}>
        Potrzeba: <b className="mono">{fmtSol(totalNeed, false, 'BNB')}</b> · zaznaczone źródła mogą dać: <b className={`mono ${totalSpare + 1e-9 < totalNeed ? 'warn-text' : 'pos'}`}>{fmtSol(totalSpare, false, 'BNB')}</b>
      </div>
      <div className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
        <div className="table-wrap" style={{ maxHeight: 340, flex: 1 }}>
          <table>
            <thead>
              <tr>
                <th />
                <th>Źródło</th>
                <th className="num">Saldo</th>
                <th className="num">Może dać</th>
              </tr>
            </thead>
            <tbody>
              {sources.map((w) => {
                const sp = spareOf(w);
                return (
                  <tr key={w.id}>
                    <td>
                      <input
                        type="checkbox"
                        checked={picked.has(w.id) && sp > 0}
                        disabled={running || sp === 0}
                        onChange={() =>
                          setPicked((prev) => {
                            const n = new Set(prev);
                            if (n.has(w.id)) n.delete(w.id);
                            else n.add(w.id);
                            return n;
                          })
                        }
                        aria-label={`Źródło ${walletName(w)}`}
                      />
                    </td>
                    <td>
                      {walletName(w)} <span className="faint small">{platformOf(w) ?? ''}</span>
                    </td>
                    <td className="num mono">{fmtSol(balanceOf(w), false, 'BNB')}</td>
                    <td className="num mono">{sp > 0 ? fmtSol(sp, false, 'BNB') : <span className="muted">—</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="table-wrap" style={{ maxHeight: 340, flex: 1 }}>
          <table>
            <thead>
              <tr>
                <th>Konto pump.fun</th>
                <th className="num">Saldo</th>
                <th className="num">Dostanie</th>
                <th>Wynik</th>
              </tr>
            </thead>
            <tbody>
              {targets.map((w) => {
                const need = needOf(w);
                const res = results[w.id];
                return (
                  <tr key={w.id}>
                    <td>{walletName(w)}</td>
                    <td className="num mono">{fmtSol(balanceOf(w), false, 'BNB')}</td>
                    <td className="num mono">{need > 0 ? fmtSol(need, false, 'BNB') : <span className="muted">—</span>}</td>
                    <td className={res ? (res.ok ? 'pos' : 'warn-text') : 'muted'}>{res?.text ?? ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </Modal>
  );
}

/**
 * FOMO płaci tylko z „Cash” (USDC na adresie Solany konta), a portfele FOMO to te same adresy. Okno zamienia SOL
 * leżący na portfelach FOMO na USDC — przez Jupitera, jak bot. Uruchamia człowiek; po jednym portfelu, z wynikiem.
 */
function FomoUsdcModal({ wallets, onClose, onDone }: { wallets: TradingWallet[]; onClose: () => void; onDone: () => Promise<unknown> }) {
  const extra = useStore((st) => st.wallet.extra);
  const solUsd = useStore((st) => st.wallet.solUsd);
  const [keepInput, setKeepInput] = useState('0.01');
  const keep = Number(keepInput.replace(',', '.'));
  const keepOk = Number.isFinite(keep) && keep >= FOMO_USDC_MIN_KEEP && keep <= 10;
  const balanceOf = (w: TradingWallet) => extra.find((x) => x.id === w.id)?.nativeBalance ?? null;
  const toSwap = (w: TradingWallet) => {
    const b = balanceOf(w);
    if (b === null || !keepOk) return 0;
    const a = b - keep;
    return a >= FOMO_USDC_MIN_SWAP ? a : 0;
  };
  const [picked, setPicked] = useState<Set<number>>(() => new Set(wallets.filter((w) => (balanceOf(w) ?? 0) - 0.01 >= FOMO_USDC_MIN_SWAP).map((w) => w.id)));
  const [results, setResults] = useState<Record<number, { ok: boolean; text: string }>>({});
  const [running, setRunning] = useState(false);
  const chosen = wallets.filter((w) => picked.has(w.id) && toSwap(w) > 0);
  const totalSol = chosen.reduce((s, w) => s + toSwap(w), 0);
  const toggle = (id: number) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const run = async () => {
    setRunning(true);
    let done = 0;
    let usdc = 0;
    try {
      for (const [i, w] of chosen.entries()) {
        if (i > 0) await new Promise((r) => setTimeout(r, 2500)); // limit zapytań Jupitera bez klucza API
        try {
          const r = await api.post<FomoUsdcResult>(`/api/account/fomo-usdc/${w.id}`, { keepSol: keep });
          if (r.status === 'done') {
            done++;
            usdc += r.usdcOut ?? 0;
          }
          setResults((p) => ({ ...p, [w.id]: { ok: r.status === 'done', text: r.status === 'done' ? `✓ ${(r.usdcOut ?? 0).toFixed(2)} USDC` : 'pominięty — za mało SOL' } }));
        } catch (err) {
          const msg = (err as Error).message;
          setResults((p) => ({ ...p, [w.id]: { ok: false, text: `błąd: ${msg}` } }));
          // blokada całej zamiany (live wyłączony, trwa sesja) — dalej nie ma sensu
          if (/LIVE_TRADING_ENABLED|sesję live/.test(msg)) break;
        }
      }
    } finally {
      setRunning(false);
      toast(`Zamieniono na ${done} portfelach — razem ${usdc.toFixed(2)} USDC na „Cash” kont FOMO`, done ? 'ok' : 'info', 10000);
      void onDone();
    }
  };

  return (
    <Modal
      title="Zamień SOL → USDC na portfelach FOMO"
      wide
      onClose={() => !running && onClose()}
      footer={
        <>
          <button className="btn" disabled={running} onClick={onClose}>
            Zamknij
          </button>
          <ActionButton className="btn-primary" disabled={running || !keepOk || chosen.length === 0} onClick={run}>
            {running ? 'Zamieniam…' : `Zamień ${fmtSol(totalSol)}${solUsd > 0 ? ` (≈ $${(totalSol * solUsd).toFixed(2)})` : ''} na USDC — ${chosen.length} portf.`}
          </ActionButton>
        </>
      }
    >
      <div className="small muted" style={{ marginBottom: 10 }}>
        FOMO kupuje tylko za „Cash”, czyli USDC na adresie Solany konta — a portfele FOMO to te same adresy. Zamiana idzie przez Jupitera (jak transakcje
        bota), z poślizgiem maks. 0,5%. To prawdziwa transakcja — po wykonaniu USDC można zamienić z powrotem tylko kolejną zamianą.
      </div>
      <div className="row" style={{ gap: 8, marginBottom: 10 }}>
        <label className="muted" htmlFor="fomo-keep">
          Zostaw na każdym portfelu
        </label>
        <input id="fomo-keep" style={{ width: 90 }} value={keepInput} disabled={running} onChange={(e) => setKeepInput(e.target.value)} />
        <span className="muted">SOL na opłaty sieci</span>
        {!keepOk && <span className="warn-text">min. {FOMO_USDC_MIN_KEEP} SOL</span>}
      </div>
      <div className="table-wrap" style={{ maxHeight: 360 }}>
        <table>
          <thead>
            <tr>
              <th />
              <th>Konto</th>
              <th className="num">Saldo</th>
              <th className="num">Do zamiany</th>
              <th>Wynik</th>
            </tr>
          </thead>
          <tbody>
            {wallets.map((w) => {
              const amount = toSwap(w);
              const res = results[w.id];
              return (
                <tr key={w.id}>
                  <td>
                    <input type="checkbox" checked={picked.has(w.id) && amount > 0} disabled={running || amount === 0} onChange={() => toggle(w.id)} aria-label={`Zamień na ${walletName(w)}`} />
                  </td>
                  <td>{walletName(w)}</td>
                  <td className="num mono">{fmtSol(balanceOf(w))}</td>
                  <td className="num mono">{amount > 0 ? fmtSol(amount) : <span className="muted">—</span>}</td>
                  <td className={res ? (res.ok ? 'pos' : 'warn-text') : 'muted'}>{res?.text ?? ''}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

/**
 * Hurtowe konta pump.fun: N par portfeli (BNB + Solana) z jedną nazwą „Pump gen 001”… Klucze powstają na serwerze
 * (szyfrowane); portfele są wyłączone z handlu w sesjach i trafiają do podzakładki „Wygenerowane”.
 */
function GeneratePumpModal({ onClose, onDone }: { onClose: () => void; onDone: (acc: AccountInfo) => Promise<void> }) {
  const [countInput, setCountInput] = useState('100');
  const [prefix, setPrefix] = useState('Pump gen');
  const count = Number(countInput);
  const ok = Number.isInteger(count) && count >= 1 && count <= 200;
  const run = async () => {
    const r = await api.post<{ account: AccountInfo; created: number; labels: string[] }>('/api/account/trading-wallets/generate-pumpfun', { count, prefix: prefix.trim() || undefined });
    await onDone(r.account);
    toast(`Utworzono ${r.created} kont pump.fun (${r.labels[0]} – ${r.labels[r.labels.length - 1]}): ${r.created * 2} portfeli, wyłączone z sesji`, 'ok', 10000);
  };
  return (
    <Modal
      title="Wygeneruj konta pump.fun"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Anuluj
          </button>
          <ActionButton className="btn-primary" disabled={!ok} onClick={run}>
            Wygeneruj {ok ? count : ''} kont
          </ActionButton>
        </>
      }
    >
      <div className="col" style={{ gap: 10 }}>
        <div className="info-box small">
          Każde konto to para portfeli z tą samą nazwą: <b>BNB</b> i <b>Solana</b> (po nazwie panel łączy je np. przy „BNB → SOL”). Klucze powstają na serwerze i są od
          razu szyfrowane; podejrzysz je przyciskiem „Klucz”. Portfele są <b>wyłączone</b> — bot nie handluje z nich w sesjach, dopóki ich nie włączysz.
        </div>
        <label className="field">
          <span className="field-label">Liczba kont (1–200)</span>
          <input autoFocus inputMode="numeric" value={countInput} onChange={(e) => setCountInput(e.target.value.replace(/[^0-9]/g, ''))} />
        </label>
        <label className="field">
          <span className="field-label">Nazwa (prefiks)</span>
          <input value={prefix} maxLength={30} onChange={(e) => setPrefix(e.target.value)} />
          <span className="small faint">Konta dostaną nazwy „{prefix.trim() || 'Pump gen'} 001”, „… 002” itd. — numeracja ciągnie się od ostatniego istniejącego.</span>
        </label>
      </div>
    </Modal>
  );
}

/** Widok portfeli: karta platformy otwiera listę jej portfeli ('all' = wszystkie, także bez platformy). */
type PlatformView = 'all' | (typeof BOT_SOURCES)[number]['id'];
const PLATFORM_VIEWS: PlatformView[] = ['all', 'fomo', 'gmgn', 'pumpfun'];

/** Ikona karty „Wszystkie” (portfele platform mają własne logo). */
function AllWalletsIcon({ size = 30 }: { size?: number }) {
  return (
    <span className="acc-all-ico" style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size * 0.55} height={size * 0.55} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="6" width="18" height="14" rx="2" />
        <path d="M3 10h18M7 6V4h10v2" />
      </svg>
    </span>
  );
}

/**
 * Pierwszy widok Kont: cztery karty (Wszystkie, FOMO, GMGN, Pump.fun) z podsumowaniem portfeli; klik otwiera listę.
 */
function PlatformCards({
  wallets,
  platformOf,
  balanceOf,
  usdOf,
  unit,
  onOpen,
}: {
  wallets: TradingWallet[];
  platformOf: (w: TradingWallet) => string | undefined;
  balanceOf: (w: TradingWallet) => number | null;
  usdOf: (w: TradingWallet) => number | null;
  unit: BalanceUnit;
  onOpen: (p: PlatformView) => void;
}) {
  const fmt = (v: number) => v.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: v >= 10 ? 2 : 4 });
  return (
    <div className="acc-cards">
      {PLATFORM_VIEWS.map((p) => {
        const list = p === 'all' ? wallets : wallets.filter((w) => platformOf(w) === p);
        const sol = list.filter((w) => w.kind === 'solana');
        const evm = list.filter((w) => w.kind === 'evm');
        const sum = (l: TradingWallet[]) => l.reduce((a, w) => a + (balanceOf(w) ?? 0), 0);
        const premium = list.filter((w) => w.tier === 'premium').length;
        const enabled = list.filter((w) => w.enabled).length;
        const info = p === 'all' ? null : sourceInfo(p);
        return (
          <button key={p} type="button" className="acc-card" style={info ? ({ '--src-color': info.color } as React.CSSProperties) : undefined} onClick={() => onOpen(p)}>
            <span className="acc-card-top">
              {p === 'all' ? <AllWalletsIcon /> : <SourceIcon id={p} size={30} />}
              <b>{p === 'all' ? 'Wszystkie' : info!.label}</b>
              <span className="acc-card-count mono">{list.length}</span>
            </span>
            <span className="acc-card-rows">
              <span>
                <span>Włączone</span>
                <b className={enabled ? 'pos' : 'faint'}>{enabled}</b>
              </span>
              <span>
                <span>Solana · BNB</span>
                <b>
                  {sol.length} · {evm.length}
                </b>
              </span>
              <span>
                <span>Zwykłe · Premium</span>
                <b>
                  {list.length - premium} · {premium}
                </b>
              </span>
              <span>
                <span>Saldo</span>
                <b className="mono">
                  {unit === 'usd' ? fmtUsd(list.reduce((a, w) => a + (usdOf(w) ?? 0), 0)) : `${fmt(sum(sol))} SOL${evm.length ? ` · ${fmt(sum(evm))} BNB` : ''}`}
                </b>
              </span>
            </span>
            <span className="acc-card-go">Otwórz listę →</span>
          </button>
        );
      })}
    </div>
  );
}

const WALLET_TIER_KEY = 'soldesk.walletTier';
function loadWalletTier(): WalletTier {
  return localStorage.getItem(WALLET_TIER_KEY) === 'premium' ? 'premium' : 'standard';
}
function fmtUsdRange(c: { minTradeUsd: number; maxTradeUsd: number; tradeSizing: 'random' | 'fixed'; fixedTradeUsd: number }): string {
  return c.tradeSizing === 'fixed' ? `stała ${c.fixedTradeUsd} USD` : `${c.minTradeUsd}–${c.maxTradeUsd} USD`;
}

/**
 * Portfele handlowe: bot otwiera pozycje z każdego włączonego portfela z listy.
 * Limit „Maks. pozycji na jeden portfel” (Ustawienia → Strategia) decyduje, ile pozycji naraz trafia na jeden portfel.
 */
function TradingWalletsTable({ account, onChange, onRefresh }: { account: AccountInfo; onChange: (a: AccountInfo) => void; onRefresh: () => Promise<unknown> }) {
  const wallet = useStore((st) => st.wallet);
  const trading = useStore((st) => st.settings.trading);
  const premiumCfg = useStore((st) => st.settings.premium);
  /** zakładka: portfele zwykłe (małe kwoty) albo premium (własne kwoty i limity — Ustawienia → Handel → Premium) */
  const [tier, setTierState] = useState<WalletTier>(loadWalletTier);
  const setTier = (v: WalletTier) => {
    setTierState(v);
    localStorage.setItem(WALLET_TIER_KEY, v);
    setSelected(new Set());
  };
  const limits = tier === 'premium' && premiumCfg ? premiumCfg : { ...trading, maxDeployedUsd: null as number | null };
  const perWallet = limits.maxPositionsPerWallet;
  const maxOpen = limits.maxOpenPositions;
  const liveActive = useStore((st) => st.session?.mode === 'live');
  const [sources, setSources] = useState(loadSources);
  /** null = karty platform (pierwszy widok); inaczej lista portfeli wybranej platformy */
  const [platform, setPlatformState] = useState<PlatformView | null>(null);
  const setPlatform = (p: PlatformView | null) => {
    setPlatformState(p);
    setSelected(new Set());
    setChainKind('all');
    setPumpGroup('accounts');
  };
  /** karta Pump.fun: podzakładka „Konta” (dotychczasowe) albo „Wygenerowane” (konta utworzone hurtowo w panelu) */
  const [pumpGroup, setPumpGroupState] = useState<'accounts' | 'generated'>('accounts');
  const setPumpGroup = (g: 'accounts' | 'generated') => {
    setPumpGroupState(g);
    setSelected(new Set());
  };
  const [genPump, setGenPump] = useState(false);
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<WalletKind>('solana');
  const [origin, setOrigin] = useState<BotSourceId | null>(null);
  const [label, setLabel] = useState('');
  const [key, setKey] = useState('');
  /** GMGN: nowy portfel wygenerowany w panelu zamiast wklejania klucza (na GMGN logujesz się nim potem przez Phantom) */
  const [keyMode, setKeyMode] = useState<'import' | 'generate'>('import');
  const generate = origin === 'gmgn' && keyMode === 'generate';
  const [editOrigin, setEditOrigin] = useState<BotSourceId | null>(null);
  const [target, setTarget] = useState<{ wallet: TradingWallet; action: 'reveal' | 'delete' | 'rename' | 'phantom' | 'login' } | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [rename, setRename] = useState('');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [fomoUsdc, setFomoUsdc] = useState(false);
  const [bnbUsdc, setBnbUsdc] = useState(false);
  const [bnbSol, setBnbSol] = useState(false);
  const [spreadBnb, setSpreadBnb] = useState(false);
  const [equalizeGmgn, setEqualizeGmgn] = useState(false);
  const [fundFomo, setFundFomo] = useState(false);
  const allWallets = account.tradingWallets ?? [];
  const tierOf = (w: TradingWallet): WalletTier => w.tier ?? 'standard';
  const platformOf = (w: TradingWallet) => sources[w.address.toLowerCase()];
  const gmgnBnbWallets = allWallets.filter((w) => w.kind === 'evm' && platformOf(w) === 'gmgn');
  const fomoBnbWallets = allWallets.filter((w) => w.kind === 'evm' && platformOf(w) === 'fomo');
  const balanceOf = (w: TradingWallet) => wallet.extra.find((x) => x.id === w.id)?.nativeBalance ?? null;
  /** saldo w dolarach (kurs sieci portfela); null = brak salda albo kursu */
  const usdOf = (w: TradingWallet) => {
    const x = wallet.extra.find((e) => e.id === w.id);
    const price = x?.nativeUsd || (w.kind === 'solana' ? wallet.solUsd : wallet.evm?.nativeUsd) || 0;
    return x?.nativeBalance !== null && x?.nativeBalance !== undefined && price > 0 ? x.nativeBalance * price : null;
  };
  const [unit, setUnitState] = useState<BalanceUnit>(loadUnit);
  const setUnit = (u: BalanceUnit) => {
    setUnitState(u);
    localStorage.setItem(BALANCE_UNIT_KEY, u);
  };
  const groupOf = (w: TradingWallet) => account.walletGroups?.[w.address.toLowerCase()];
  const pumpAll = allWallets.filter((w) => platformOf(w) === 'pumpfun');
  const pumpGroupCounts = { accounts: pumpAll.filter((w) => groupOf(w) !== 'generated').length, generated: pumpAll.filter((w) => groupOf(w) === 'generated').length };
  const platformWallets =
    platform === null || platform === 'all'
      ? allWallets
      : platform === 'pumpfun'
        ? pumpAll.filter((w) => (groupOf(w) === 'generated') === (pumpGroup === 'generated'))
        : allWallets.filter((w) => platformOf(w) === platform);
  const tierCounts: Record<WalletTier, number> = {
    standard: platformWallets.filter((w) => tierOf(w) === 'standard').length,
    premium: platformWallets.filter((w) => tierOf(w) === 'premium').length,
  };
  const list = platformWallets.filter((w) => tierOf(w) === tier);
  const [chainKind, setChainKind] = useState<'all' | WalletKind>('all');
  const chainCounts: Record<'all' | WalletKind, number> = {
    all: list.length,
    solana: list.filter((w) => w.kind === 'solana').length,
    evm: list.filter((w) => w.kind === 'evm').length,
  };
  const visibleList = chainKind === 'all' ? list : list.filter((w) => w.kind === chainKind);
  const loginOf = (address: string) => (account.botLogins ?? []).find((l) => l.address === address);
  const fomoSolWallets = allWallets.filter((w) => w.kind === 'solana' && sources[w.address.toLowerCase()] === 'fomo');
  const lockTitle = liveActive ? 'Najpierw zakończ sesję live' : undefined;
  const allSelected = visibleList.length > 0 && visibleList.every((w) => selected.has(w.id));
  const someSelected = !allSelected && visibleList.some((w) => selected.has(w.id));
  const [sort, setSortState] = useState<WalletSort>(loadWalletSort);
  const setSort = (v: WalletSort) => {
    setSortState(v);
    localStorage.setItem(WALLET_SORT_KEY, v);
  };
  // sortowanie po saldzie — po wartości w dolarach, żeby SOL i BNB dało się porównać (bez kursu: saldo natywne)
  const rows = sortWallets(visibleList, sort, (w) => usdOf(w) ?? balanceOf(w), (w) => sourceInfo(platformOf(w))?.label ?? null);
  /** klik w nagłówek: saldo przełącza malejąco/rosnąco, inne kolumny — włącz, a drugi klik wraca do kolejności dodania */
  const sortBy = (col: 'name' | 'platform' | 'balance' | 'enabled') =>
    setSort(col === 'balance' ? (sort === 'balance-desc' ? 'balance-asc' : 'balance-desc') : sort === col ? 'added' : col);
  const arrow = (col: 'name' | 'platform' | 'balance' | 'enabled') =>
    col === 'balance' ? (sort === 'balance-desc' ? ' ▼' : sort === 'balance-asc' ? ' ▲' : '') : sort === col ? (col === 'enabled' ? ' ▼' : ' ▲') : '';
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(visibleList.map((w) => w.id)));
  const toggleOne = (id: number) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const closeAdd = () => {
    setAdding(false);
    setKind('solana');
    setLabel('');
    setKey('');
    setOrigin(null);
    setKeyMode('import');
  };
  const close = () => {
    setTarget(null);
    setRevealed(null);
  };

  // portfel handlowy pochodzi z platformy (pump.fun / GMGN / FOMO): klucz wklejony z platformy albo — dla GMGN — wygenerowany w panelu
  const add = async () => {
    let r: { account: AccountInfo; wallet: TradingWallet };
    try {
      r = await api.post<{ account: AccountInfo; wallet: TradingWallet }>('/api/account/trading-wallets', {
        kind,
        source: generate ? 'generate' : 'import',
        label: label.trim() || `${tier === 'premium' ? 'Premium' : 'Portfel'} ${list.length + 1}`,
        tier,
        ...(generate ? {} : { privateKey: key }),
      });
    } catch (err) {
      // portfel mógł się zapisać mimo błędu (np. odpowiedź zerwał restart serwera) albo już był na liście —
      // świeża lista z serwera, żeby było go widać; komunikat błędu pokazuje przycisk
      void api.get<AccountInfo>('/api/account').then(syncWalletMeta).then(onChange).catch(() => undefined);
      throw err;
    }
    saveSource(r.wallet.address, origin);
    setSources(loadSources());
    onChange(r.account);
    closeAdd();
    toast(
      generate
        ? `Utworzono portfel ${shortAddr(r.wallet.address)} — zasil go ${kind === 'evm' ? 'BNB/ETH' : 'SOL'}. Na GMGN zaloguj się nim przyciskiem „Zaloguj ↗” w tabeli.`
        : `Dodano portfel ${shortAddr(r.wallet.address)} — zasil go ${kind === 'evm' ? 'BNB/ETH' : 'SOL'}, zanim bot z niego kupi`,
      'ok',
      9000,
    );
  };

  /** przeniesienie zaznaczonych portfeli do drugiej zakładki (zwykłe ↔ premium) — działa także w trakcie sesji */
  const bulkMove = async () => {
    const to: WalletTier = tier === 'premium' ? 'standard' : 'premium';
    const toMove = list.filter((w) => selected.has(w.id));
    for (const w of toMove) onChange(await api.post<AccountInfo>(`/api/account/trading-wallets/${w.id}`, { tier: to }));
    setSelected(new Set());
    toast(`Przeniesiono ${toMove.length} portfeli do ${to === 'premium' ? 'premium' : 'zwykłych'}`, 'ok');
  };

  const bulkDelete = async () => {
    const toDelete = list.filter((w) => selected.has(w.id));
    for (const w of toDelete) {
      // onChange od razu po każdym udanym usunięciu — błąd w środku serii nie gubi już wykonanych usunięć
      onChange(await api.post<AccountInfo>(`/api/account/trading-wallets/${w.id}/delete`));
      setSelected((s) => {
        const n = new Set(s);
        n.delete(w.id);
        return n;
      });
    }
    setBulkDeleting(false);
    toast(`Usunięto ${toDelete.length} portfeli`, 'ok');
  };

  return (
    <Panel
      title={
        platform === null ? (
          `Portfele handlowe (${allWallets.length})`
        ) : (
          <span className="acc-crumb">
            <button className="btn btn-sm" onClick={() => setPlatform(null)} title="Wróć do kart platform">
              ← Platformy
            </button>
            {platform === 'all' ? <AllWalletsIcon size={22} /> : <SourceIcon id={platform} size={22} />}
            <span>
              {platform === 'all' ? 'Wszystkie portfele' : sourceInfo(platform)!.label} ({platformWallets.length})
            </span>
            <InfoTip>
              Bot otwiera pozycje z <b>włączonych portfeli</b>; sprzedaż zawsze idzie z portfela, który pozycję otworzył.{' '}
              {tier === 'premium' ? 'Portfele premium' : 'Portfele zwykłe'}: kwota {fmtUsdRange(limits)} ·{' '}
              {perWallet === 0 ? 'bez limitu pozycji na portfel' : `maks. ${perWallet} poz. na portfel`} · maks. {maxOpen} otwartych pozycji
              {limits.maxDeployedUsd !== null ? ` · maks. ${limits.maxDeployedUsd} USD w pozycjach` : ''} (Ustawienia → Handel → {tier === 'premium' ? 'Premium' : 'Zwykłe'}).
            </InfoTip>
          </span>
        )
      }
      flush
      actions={
        <>
          {selected.size > 0 && (
            <ActionButton className="btn-sm" onClick={bulkMove} title="Zmiana poziomu dotyczy kolejnych zakupów; otwarte pozycje sprzedają się normalnie">
              {tier === 'premium' ? 'Przenieś do zwykłych' : 'Przenieś do premium'} ({selected.size})
            </ActionButton>
          )}
          {selected.size > 0 && (
            <button className="btn btn-red btn-sm" disabled={liveActive} title={lockTitle} onClick={() => setBulkDeleting(true)}>
              Usuń zaznaczone ({selected.size})
            </button>
          )}
          {visibleList.some((w) => w.kind === 'evm') && (
            <button className="btn btn-sm" disabled={liveActive} title={lockTitle ?? 'Zamień BNB z portfeli BNB na USDC (BNB Chain) — pump.fun kupuje za USDC'} onClick={() => setBnbUsdc(true)}>
              Zamień BNB → USDC
            </button>
          )}
          {(platform === 'pumpfun' || platform === 'all') && visibleList.some((w) => w.kind === 'evm' && platformOf(w) === 'pumpfun') && (
            <button className="btn btn-sm" disabled={liveActive} title={lockTitle ?? 'Prześlij BNB z portfeli BNB kont pump.fun jako SOL na ich portfele Solany — pump.fun płaci SOL-em'} onClick={() => setBnbSol(true)}>
              BNB → SOL (pump.fun)
            </button>
          )}
          {(platform === 'pumpfun' || platform === 'all') && allWallets.some((w) => w.kind === 'evm' && platformOf(w) === 'pumpfun') && (
            <button className="btn btn-sm" disabled={liveActive} title={lockTitle ?? 'Doładuj portfele BNB kont pump.fun BNB-em z innych portfeli bota — na handel w sesji'} onClick={() => setSpreadBnb(true)}>
              Rozdziel BNB → pump.fun
            </button>
          )}
          {fomoBnbWallets.length > 1 && (platform === 'fomo' || platform === 'all') && (
            <button className="btn btn-sm" title="BNB z niezalogowanych kont FOMO na zalogowane, do progu publikacji" onClick={() => setFundFomo(true)}>
              Dopełnij zalogowane FOMO
            </button>
          )}
          {gmgnBnbWallets.length > 1 && (platform === 'gmgn' || platform === 'all') && (
            <button className="btn btn-sm" title="Doładuj każde konto GMGN do równej kwoty w BNB" onClick={() => setEqualizeGmgn(true)}>
              Rozprowadź BNB po równo
            </button>
          )}
          {fomoSolWallets.length > 0 && (platform === 'fomo' || platform === 'all') && (
            <button
              className="btn btn-sm"
              disabled={liveActive}
              title={lockTitle ?? 'FOMO kupuje tylko za „Cash” (USDC) — zamień SOL z portfeli FOMO na USDC'}
              onClick={() => setFomoUsdc(true)}
            >
              Zamień SOL → USDC (FOMO)
            </button>
          )}
          {platform === 'pumpfun' && pumpGroup === 'generated' && (
            <button className="btn btn-sm" disabled={liveActive} title={lockTitle ?? 'Utwórz hurtowo konta pump.fun: para portfeli BNB + Solana na konto, wyłączone z handlu w sesjach'} onClick={() => setGenPump(true)}>
              + Wygeneruj konta
            </button>
          )}
          <ActionButton className="btn-icon" onClick={onRefresh} title="Odśwież listę portfeli i salda">
            ↻
          </ActionButton>
          <button className="btn btn-primary" disabled={liveActive} title={lockTitle ?? 'Dodaj portfel, z którego bot będzie handlował'} onClick={() => {
              if (platform && platform !== 'all') setOrigin(platform);
              setAdding(true);
            }}>
            {tier === 'premium' && platform !== null ? '+ Dodaj portfel premium' : '+ Dodaj portfel'}
          </button>
        </>
      }
    >
      {platform === null ? (
        <PlatformCards wallets={allWallets} platformOf={platformOf} balanceOf={balanceOf} usdOf={usdOf} unit={unit} onOpen={setPlatform} />
      ) : (
      <>
      <div className="acc-filters">
        {platform === 'pumpfun' && (
          <>
            <span className="acc-filter-label">Konta</span>
            <div className="seg seg-sm" role="tablist" aria-label="Konta pump.fun">
              {(['accounts', 'generated'] as const).map((g) => (
                <button key={g} role="tab" aria-selected={pumpGroup === g} className={pumpGroup === g ? 'on' : ''} onClick={() => setPumpGroup(g)}>
                  {g === 'generated' ? 'Wygenerowane' : 'Konta'} · {pumpGroupCounts[g]}
                </button>
              ))}
            </div>
          </>
        )}
        <span className="acc-filter-label">Rodzaj</span>
        <div className="seg seg-sm" role="tablist" aria-label="Rodzaj portfeli">
          {(['standard', 'premium'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tier === t} className={tier === t ? 'on' : ''} onClick={() => setTier(t)}>
              {t === 'premium' ? 'Premium' : 'Zwykłe'} · {tierCounts[t]}
            </button>
          ))}
        </div>
        <span className="acc-filter-label">Sieć</span>
        <div className="seg seg-sm" aria-label="Sieć portfeli">
          {(['all', 'solana', 'evm'] as const).map((k) => (
            <button key={k} className={chainKind === k ? 'on' : ''} onClick={() => setChainKind(k)}>
              {k === 'all' ? 'Wszystkie' : k === 'solana' ? 'Solana' : 'BNB'} · {chainCounts[k]}
            </button>
          ))}
        </div>
        <span className="grow" />
        <span className="acc-filter-label">Saldo</span>
        <div className="seg seg-sm" role="tablist" aria-label="Saldo w">
          {(['usd', 'native'] as const).map((u) => (
            <button key={u} role="tab" aria-selected={unit === u} className={unit === u ? 'on' : ''} onClick={() => setUnit(u)} title={u === 'usd' ? 'Salda w dolarach' : 'Salda w walucie sieci (SOL / BNB)'}>
              {u === 'usd' ? '$' : 'SOL'}
            </button>
          ))}
        </div>
        {list.length > 1 && (
          <>
            <span className="acc-filter-label">Sortuj</span>
            <Dropdown value={sort} options={WALLET_SORTS} onChange={setSort} ariaLabel="Sortowanie portfeli" />
          </>
        )}
      </div>
      {list.length === 0 && platform === 'pumpfun' && pumpGroup === 'generated' && tier === 'standard' ? (
        <div className="bots-empty" style={{ padding: '22px 16px' }}>
          <div className="muted">Brak wygenerowanych kont pump.fun. Utwórz je przyciskiem „+ Wygeneruj konta” — każde konto to para portfeli BNB + Solana, wyłączona z handlu w sesjach.</div>
        </div>
      ) : list.length === 0 && tier === 'premium' ? (
        <div className="bots-empty" style={{ padding: '22px 16px' }}>
          <div className="muted">
            Brak portfeli premium. Dodaj nowy przyciskiem „+ Dodaj portfel premium” albo zaznacz portfele w zakładce Zwykłe i przenieś je tutaj. Premium handlują własnymi kwotami (np. powyżej 25 USD) — ustawisz je w Ustawienia → Handel → Premium.
          </div>
        </div>
      ) : list.length === 0 ? (
        <div className="bots-empty" style={{ padding: '22px 16px' }}>
          <div className="muted">Nie masz jeszcze portfeli handlowych. Dodaj co najmniej jeden (klucz prywatny z pump.fun albo FOMO, a dla GMGN możesz wygenerować nowy portfel w panelu), żeby bot mógł handlować w trybie live.</div>
        </div>
      ) : visibleList.length === 0 ? (
        <div className="bots-empty" style={{ padding: '22px 16px' }}>
          <div className="muted">Brak portfeli {platform && platform !== 'all' ? `${sourceInfo(platform)!.label} ` : ''}w sieci {chainKind === 'solana' ? 'Solana' : 'BNB'}.</div>
        </div>
      ) : (
        <div className="table-wrap" style={{ maxHeight: 'none' }}>
          <table className="bots-table">
            <thead>
              <tr>
                <th className="col-check">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = someSelected;
                    }}
                    onChange={toggleAll}
                    aria-label="Zaznacz wszystkie"
                  />
                </th>
                <th className="sortable" onClick={() => sortBy('name')} title="Sortuj po nazwie">
                  Portfel{arrow('name')}
                </th>
                <th className="sortable" onClick={() => sortBy('platform')} title="Sortuj po platformie">
                  Źródło{arrow('platform')}
                </th>
                <th>Adres</th>
                <th className="num sortable" onClick={() => sortBy('balance')} title="Sortuj po saldzie">
                  Saldo{arrow('balance')}
                </th>
                <th className="sortable" onClick={() => sortBy('enabled')} title="Włączone najpierw">
                  Status{arrow('enabled')}
                </th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((w) => {
                const info = wallet.extra.find((x) => x.id === w.id);
                const src = sources[w.address.toLowerCase()];
                return (
                  <tr key={w.id}>
                    <td className="col-check">
                      <input type="checkbox" checked={selected.has(w.id)} disabled={liveActive} onChange={() => toggleOne(w.id)} aria-label={`Zaznacz ${w.label || `Portfel #${w.id}`}`} />
                    </td>
                    <td>
                      <div className="bot-name">
                        <span className="acc-plat-ico" title={sourceInfo(src)?.label ?? 'Brak platformy'}>
                          {src ? <SourceIcon id={src} size={24} /> : '?'}
                        </span>
                        <span>
                          <b>{w.label || `Portfel #${w.id}`}</b>
                          <button
                            className="link-edit"
                            title="Zmień nazwę i platformę"
                            onClick={() => {
                              const s = sources[w.address.toLowerCase()];
                              setRename(w.label);
                              setEditOrigin(BOT_SOURCES.some((b) => b.id === s) ? s! : null);
                              setTarget({ wallet: w, action: 'rename' });
                            }}
                          >
                            ✎
                          </button>
                          <div className="small faint">od {fmtDateTime(w.createdAt)}</div>
                        </span>
                      </div>
                    </td>
                    <td>
                      {sourceInfo(src) ? (
                        <span className="src-cell">
                          <SourceIcon id={src} size={20} />
                          {sourceInfo(src)!.label}
                        </span>
                      ) : (
                        <span className="faint">—</span>
                      )}
                    </td>
                    <td>
                      <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                        <ExtLink className="mono" href={addressUrl(w.kind === 'evm' ? info?.chain ?? 'bsc' : 'solana', w.address, 'address')} title={w.address}>
                          {shortAddr(w.address)}
                        </ExtLink>
                        <button className="btn btn-ghost btn-sm" title="Kopiuj adres" onClick={() => void navigator.clipboard.writeText(w.address).then(() => toast('Skopiowano adres', 'ok'))}>
                          Kopiuj
                        </button>
                      </div>
                      {info?.error && <div className="err-box small">{info.error}</div>}
                    </td>
                    <td className="num">
                      {unit === 'usd' && usdOf(w) !== null ? fmtUsd(usdOf(w)) : fmtSol(info?.nativeBalance ?? null, false, info?.nativeSymbol ?? (w.kind === 'evm' ? 'BNB' : 'SOL'))}
                    </td>
                    <td>
                      {w.enabled ? (
                        <Badge tone="green" dot>
                          W użyciu
                        </Badge>
                      ) : (
                        <Badge tone="gray">Wyłączony</Badge>
                      )}
                    </td>
                    <td className="right">
                      <div className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                        <ActionButton
                          className="btn-sm"
                          disabled={liveActive}
                          title={lockTitle}
                          onClick={async () => onChange(await api.post<AccountInfo>(`/api/account/trading-wallets/${w.id}`, { enabled: !w.enabled }))}
                        >
                          {w.enabled ? 'Wyłącz' : 'Włącz'}
                        </ActionButton>
                        <LoginButton source={sources[w.address.toLowerCase()]} address={w.address} onSetup={() => setTarget({ wallet: w, action: 'phantom' })} />
                        {sources[w.address.toLowerCase()] === 'gmgn' && (
                          <ActionButton
                            className="btn-sm"
                            title="Otwiera okno tego profilu GMGN na Twoim ekranie serwera (Mój ekran) — podłącz w nim X. Po skończeniu zamknij okno."
                            onClick={async () => {
                              const res = await api.post<{ status: 'ok' | 'busy'; message: string }>('/api/callout/gmgn-window', { address: w.address });
                              toast(res.message, res.status === 'ok' ? 'ok' : 'info', 10000);
                            }}
                          >
                            Podłącz X
                          </ActionButton>
                        )}
                        <button className="btn btn-sm" title="Login i hasło do pump.fun dla tego portfela" onClick={() => setTarget({ wallet: w, action: 'login' })}>
                          {loginOf(w.address) ? 'pump.fun ✓' : 'pump.fun'}
                        </button>
                        <button className="btn btn-sm" onClick={() => setTarget({ wallet: w, action: 'reveal' })}>
                          Klucz
                        </button>
                        <button className="btn btn-sm btn-ghost" disabled={liveActive} title={lockTitle} onClick={() => setTarget({ wallet: w, action: 'delete' })}>
                          Usuń
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}

      {adding && (
        <Modal
          title={tier === 'premium' ? 'Dodaj portfel premium' : 'Dodaj portfel handlowy'}
          onClose={closeAdd}
          footer={
            <>
              <button className="btn" onClick={closeAdd}>
                Anuluj
              </button>
              <ActionButton className="btn-primary" disabled={!origin || (!generate && !key.trim())} onClick={add}>
                {generate ? '+ Wygeneruj portfel' : '+ Dodaj portfel'}
              </ActionButton>
            </>
          }
        >
          <div className="col" style={{ gap: 6 }}>
            <span className="field-label">Sieć portfela</span>
            <div className="seg" role="radiogroup" aria-label="Sieć portfela">
              <button type="button" role="radio" aria-checked={kind === 'solana'} className={kind === 'solana' ? 'on' : ''} onClick={() => setKind('solana')}>
                Solana
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={kind === 'evm'}
                className={kind === 'evm' ? 'on' : ''}
                onClick={() => setKind('evm')}
              >
                EVM (BNB i inne)
              </button>
            </div>
          </div>
          <div className="col" style={{ gap: 6 }}>
            <span className="field-label">Platforma tego portfela</span>
            <SourcePicker
              value={origin}
              onChange={(o) => {
                setOrigin(o);
                setKeyMode(o === 'gmgn' ? 'generate' : 'import');
              }}
            />
            <InfoTip>Na tę platformę portfel będzie się logował w zakładce Callout.</InfoTip>
          </div>
          <label className="field">
            <span className="field-label">Nazwa (opcjonalnie)</span>
            <input autoFocus placeholder={`np. Portfel ${list.length + 1}`} value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} />
          </label>
          {origin === 'gmgn' && (
            <div className="col" style={{ gap: 6 }}>
              <span className="field-label">Klucz portfela</span>
              <div className="seg" role="radiogroup" aria-label="Skąd wziąć klucz">
                <button type="button" role="radio" aria-checked={generate} className={generate ? 'on' : ''} onClick={() => setKeyMode('generate')}>
                  Wygeneruj nowy w panelu
                </button>
                <button type="button" role="radio" aria-checked={!generate} className={generate ? '' : 'on'} onClick={() => setKeyMode('import')}>
                  Mam klucz prywatny
                </button>
              </div>
            </div>
          )}
          {generate ? (
            <div className="info-box small">
              Panel utworzy nowy portfel {kind === 'evm' ? 'EVM' : 'Solana'} i zapisze jego klucz zaszyfrowany (podgląd i kopia: przycisk „Klucz”). Klucz z GMGN nie jest potrzebny — działa to w drugą stronę: zasil portfel{' '}
              {kind === 'evm' ? 'BNB/ETH' : 'SOL'}, a na GMGN zaloguj się nim przez Phantom (przycisk „Zaloguj ↗” w tabeli przeniesie klucz do Phantoma).
            </div>
          ) : kind === 'evm' ? (
            <>
              <textarea
                className="mono"
                rows={3}
                autoComplete="off"
                spellCheck={false}
                placeholder="Klucz prywatny EVM (0x… 64 znaki hex) albo fraza seed (12 lub 24 słowa) — nie adres portfela"
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
              <div className="row" style={{ gap: 6 }}>
                <span className="muted">Skąd wziąć klucz?</span>
                <InfoTip>
                  <EvmKeyHint />
                </InfoTip>
              </div>
            </>
          ) : (
            <>
              <textarea
                className="mono"
                rows={3}
                autoComplete="off"
                spellCheck={false}
                placeholder="Klucz PRYWATNY Solana (87–88 znaków base58 albo tablica JSON) — nie adres portfela"
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
              <div className="row" style={{ gap: 6 }}>
                <span className="muted">Skąd wziąć klucz?</span>
                <InfoTip>
                  <KeyHint origin={origin} />
                </InfoTip>
              </div>
            </>
          )}
        </Modal>
      )}

      {target?.action === 'rename' && (
        <Modal
          title="Edytuj portfel"
          onClose={close}
          footer={
            <>
              <button className="btn" onClick={close}>
                Anuluj
              </button>
              <ActionButton
                className="btn-primary"
                onClick={async () => {
                  onChange(await api.post<AccountInfo>(`/api/account/trading-wallets/${target.wallet.id}`, { label: rename }));
                  if (editOrigin) saveSource(target.wallet.address, editOrigin);
                  setSources(loadSources());
                  close();
                }}
              >
                Zapisz
              </ActionButton>
            </>
          }
        >
          <label className="field">
            <span className="field-label">Nazwa</span>
            <input autoFocus value={rename} maxLength={40} placeholder="np. Portfel 2" onChange={(e) => setRename(e.target.value)} />
          </label>
          <div className="col" style={{ gap: 6 }}>
            <span className="field-label">Platforma tego portfela</span>
            <SourcePicker value={editOrigin} onChange={setEditOrigin} />
            {!editOrigin && (
              <span className="small warn-text">Ten portfel nie ma przypisanej platformy — wybierz ją, żeby móc się nim zalogować w zakładce Callout.</span>
            )}
          </div>
        </Modal>
      )}

      {target?.action === 'phantom' && (
        <PhantomLoginModal
          name={target.wallet.label || `Portfel #${target.wallet.id}`}
          address={target.wallet.address}
          source={sources[target.wallet.address.toLowerCase()]}
          revealUrl={`/api/account/trading-wallets/${target.wallet.id}/reveal`}
          onClose={close}
        />
      )}
      {target?.action === 'login' && (
        <BotLoginModal
          address={target.wallet.address}
          title={target.wallet.label || `Portfel #${target.wallet.id}`}
          current={loginOf(target.wallet.address) ?? null}
          onChange={onChange}
          onClose={close}
        />
      )}
      {target?.action === 'reveal' && (
        <Modal title={`Klucz portfela ${shortAddr(target.wallet.address)}`} onClose={close}>
          {revealed === null ? (
            <>
              <div className="small muted">Klucz przyda się do importu w Phantomie (kopia zapasowa, wypłata środków). Upewnij się, że nikt nie patrzy na ekran.</div>
              <ActionButton className="btn-primary" onClick={async () => setRevealed((await api.post<{ value: string }>(`/api/account/trading-wallets/${target.wallet.id}/reveal`)).value)}>
                Pokaż klucz
              </ActionButton>
            </>
          ) : (
            <>
              <textarea className="mono" rows={3} readOnly value={revealed} />
              <div className="warn-text small">Nie udostępniaj tego klucza nikomu. Zamknij okno po użyciu.</div>
            </>
          )}
        </Modal>
      )}

      {target?.action === 'delete' && (
        <Modal
          title={`Usuń portfel ${target.wallet.label || shortAddr(target.wallet.address)}`}
          onClose={close}
          footer={
            <>
              <button className="btn" onClick={close}>
                Anuluj
              </button>
              <ActionButton
                className="btn-red"
                onClick={async () => {
                  onChange(await api.post<AccountInfo>(`/api/account/trading-wallets/${target.wallet.id}/delete`));
                  close();
                }}
                success="Portfel usunięty z listy"
              >
                Usuń z listy
              </ActionButton>
            </>
          }
        >
          <div className="info-box small">
            Portfel zniknie z listy i bot przestanie z niego handlować. Jeśli są na nim środki, najpierw zrób kopię klucza (przycisk „Klucz”) — albo zamiast usuwać, po prostu go wyłącz. Portfela z otwartą pozycją nie da się usunąć.
          </div>
        </Modal>
      )}

      {fundFomo && <FundFomoModal wallets={fomoBnbWallets} onClose={() => setFundFomo(false)} onRefresh={onRefresh} />}
      {equalizeGmgn && <EqualizeGmgnModal wallets={gmgnBnbWallets} onClose={() => setEqualizeGmgn(false)} onRefresh={onRefresh} />}
      {spreadBnb && <SpreadBnbModal wallets={allWallets} platformOf={platformOf} onClose={() => setSpreadBnb(false)} onDone={onRefresh} />}
      {bnbSol && <BnbUsdcModal toSol wallets={visibleList.filter((w) => w.kind === 'evm' && platformOf(w) === 'pumpfun')} onClose={() => setBnbSol(false)} onDone={onRefresh} />}
      {bnbUsdc && <BnbUsdcModal wallets={visibleList.filter((w) => w.kind === 'evm')} onClose={() => setBnbUsdc(false)} onDone={onRefresh} />}
      {fomoUsdc && <FomoUsdcModal wallets={fomoSolWallets} onClose={() => setFomoUsdc(false)} onDone={onRefresh} />}
      {genPump && (
        <GeneratePumpModal
          onClose={() => setGenPump(false)}
          onDone={async (acc) => {
            const synced = await syncWalletMeta(acc);
            setSources(loadSources());
            onChange(synced);
            setTier('standard');
            setChainKind('all');
            setGenPump(false);
          }}
        />
      )}
      {bulkDeleting && (
        <Modal
          title={`Usuń ${selected.size} portfeli`}
          onClose={() => setBulkDeleting(false)}
          footer={
            <>
              <button className="btn" onClick={() => setBulkDeleting(false)}>
                Anuluj
              </button>
              <ActionButton className="btn-red" onClick={bulkDelete} success="Portfele usunięte">
                Usuń z listy ({selected.size})
              </ActionButton>
            </>
          }
        >
          <div className="info-box small">
            Zaznaczone portfele znikną z listy i bot przestanie z nich handlować. Jeśli są na nich środki, najpierw zrób kopię kluczy (przycisk „Klucz”) — albo zamiast usuwać, po prostu je
            wyłącz. Portfela z otwartą pozycją nie da się usunąć.
          </div>
        </Modal>
      )}
    </Panel>
  );
}

export function Account() {
  const [account, setAccount] = useState<AccountInfo | null>(null);
  useEffect(() => {
    void api.get<AccountInfo>('/api/account').then(syncWalletMeta).then(setAccount).catch(() => undefined);
  }, []);

  if (!account) return <div className="muted">Ładowanie…</div>;
  return (
    <div className="big-ui">
      <PageHeader icon={PageIcons.user} title="Konta" desc="Portfele handlowe — bot handluje z każdego włączonego portfela." />

      <TradingWalletsTable
        account={account}
        onChange={setAccount}
        onRefresh={async () => {
          await api.post('/api/wallet/refresh').catch(() => undefined);
          setAccount(await syncWalletMeta(await api.get<AccountInfo>('/api/account')));
        }}
      />
    </div>
  );
}
