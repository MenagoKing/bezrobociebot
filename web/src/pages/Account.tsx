import { useEffect, useState } from 'react';
import { type AccountInfo, type BotLogin, type TradingWallet, type WalletKind } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { ActionButton, Badge, Modal, PageHeader, PageIcons, Panel } from '../components/ui.tsx';
import { fmtAgo, fmtDateTime, fmtSol } from '../format.ts';
import { openExternal } from '../openExternal.ts';
import { toast, useStore } from '../store.ts';
import { addressUrl } from '../chains.ts';
import { ExtLink } from '../components/ExtLink.tsx';

const SECRET_LABEL: Record<string, [string, string]> = {
  wallet_private_key: ['Klucz prywatny portfela', 'Wymagany tylko w trybie live. Base58 albo tablica JSON (eksport z Phantom / solana-keygen). Zmiana na inny portfel: „Zmień portfel” powyżej.'],
  rpc_url: ['Prywatny URL RPC Solany', 'Opcjonalny (np. z kluczem API dostawcy). Bez niego używany jest publiczny RPC z pola wyżej. Zalecany w trybie live.'],
  evm_private_key: ['Klucz prywatny portfela EVM', 'Wymagany tylko w trybie live na sieciach EVM (np. Robinhood Chain). 64 znaki hex — eksport z MetaMask/Rabby. Adres EVM ustawi się sam. Zmiana na inny portfel: „Zmień portfel” powyżej.'],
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
          <div className="small muted">Wartość jest szyfrowana AES-256-GCM kluczem głównym serwera i nigdy nie trafia do logów.</div>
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
// Tabela botów: każdy bot to osobny portfel (Solana albo EVM).
// Na każdej sieci jeden bot jest aktywny (to nim handluje sesja), pozostałe czekają w rezerwie.
// ---------------------------------------------------------------------------

const NAMES_KEY = 'soldesk.botNames';

export function loadNames(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(NAMES_KEY) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

function saveName(address: string, name: string): void {
  const all = loadNames();
  if (name.trim()) all[address.toLowerCase()] = name.trim();
  else delete all[address.toLowerCase()];
  localStorage.setItem(NAMES_KEY, JSON.stringify(all));
}

const SOURCES_KEY = 'soldesk.botSources';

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
const APP_SOURCE = { id: 'soldesk', label: 'Utworzony w aplikacji', mono: 'SD', color: '#8b6cff' } as const;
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

export interface BotRow {
  key: string;
  kind: WalletKind;
  address: string;
  active: boolean;
  /** id w archiwum — tylko dla botów w rezerwie */
  archiveId: number | null;
  since: number | null;
}

export function buildRows(account: AccountInfo): BotRow[] {
  const rows: BotRow[] = [];
  // aplikacja działa na Solanie — portfele EVM nie są pokazywane
  for (const kind of ['solana'] as WalletKind[]) {
    const secret = account.secrets.find((s) => s.name === (kind === 'solana' ? 'wallet_private_key' : 'evm_private_key'));
    const address = kind === 'solana' ? account.walletAddress : account.evmWalletAddress;
    if (secret?.isSet && address) rows.push({ key: `${kind}:active`, kind, address, active: true, archiveId: null, since: secret.updatedAt });
    for (const a of account.archivedWallets.filter((w) => w.kind === kind)) {
      rows.push({ key: `${kind}:${a.id}`, kind, address: a.address, active: false, archiveId: a.id, since: a.archivedAt });
    }
  }
  return rows;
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
/** Platforma, na którą prowadzi „Zaloguj” — źródło bota, a gdy inne/nieustawione: pump.fun. */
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
      <div className="small faint">Hasło jest szyfrowane jak klucz portfela.{current ? ` Ostatnia zmiana: ${fmtDateTime(current.updatedAt)}.` : ''}</div>
    </Modal>
  );
}

const BATCH_SIZES = [1, 5, 10, 20] as const;

function NewBotModal({ account, onDone, onClose }: { account: AccountInfo; onDone: (a: AccountInfo) => void; onClose: () => void }) {
  const kind: WalletKind = 'solana';
  const [source, setSource] = useState<'generate' | 'import'>('generate');
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [origin, setOrigin] = useState<BotSourceId | null>(null);
  const [pfLogin, setPfLogin] = useState('');
  const [pfPassword, setPfPassword] = useState('');
  const [count, setCount] = useState<number>(1);
  const [progress, setProgress] = useState<number | null>(null);
  const hasActiveNow = () => buildRows(account).some((r) => r.kind === kind && r.active);
  const ready = source === 'generate' || (!!key.trim() && !!origin);

  const createOne = async (hasActive: boolean): Promise<{ account: AccountInfo; address: string }> => {
    let created: { account: AccountInfo; address: string };
    if (source === 'generate' && !hasActive) {
      created = await api.post<{ account: AccountInfo; address: string }>('/api/account/generate-wallet', { kind });
    } else {
      created = await api.post<{ account: AccountInfo; address: string }>('/api/account/change-wallet', {
        kind,
        source,
        ...(source === 'import' ? { privateKey: key } : {}),
      });
    }
    let acc = created.account;
    if (pfLogin.trim() && count === 1) {
      try {
        acc = await api.put<AccountInfo>(`/api/account/bot-logins/${created.address}`, { login: pfLogin.trim(), ...(pfPassword ? { password: pfPassword } : {}) });
      } catch (e) {
        toast(`Bot dodany, ale nie zapisano logowania pump.fun: ${(e as Error).message}`, 'warn', 9000);
      }
    }
    return { account: acc, address: created.address };
  };

  const create = async () => {
    let hasActive = hasActiveNow();
    let acc = account;
    const addresses: string[] = [];
    for (let i = 0; i < count; i++) {
      if (count > 1) setProgress(i + 1);
      const created = await createOne(hasActive);
      acc = created.account;
      hasActive = true;
      addresses.push(created.address);
      // bez podanej nazwy (albo przy kilku naraz): kolejny numer (Bot 1, Bot 2…), zapamiętany na stałe dla tego portfela
      const label = count === 1 ? name.trim() : '';
      saveName(created.address, label || `Bot ${Object.keys(loadNames()).length + 1}`);
      saveSource(created.address, source === 'import' ? origin : 'soldesk');
    }
    setProgress(null);
    onDone(acc);
    onClose();
    const names = loadNames();
    toast(count === 1 ? `Dodano bota: ${names[addresses[0]!.toLowerCase()] ?? shortAddr(addresses[0]!)}` : `Dodano ${count} botów`, 'ok', 7000);
  };

  const hasActive = hasActiveNow();

  return (
    <Modal
      title="Nowy bot"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Anuluj
          </button>
          <ActionButton className="btn-primary" disabled={!ready} onClick={create}>
            {count > 1 ? `+ Dodaj ${count} botów` : '+ Dodaj bota'}
          </ActionButton>
        </>
      }
    >
      <label className="field">
        <span className="field-label">Nazwa (opcjonalnie)</span>
        <input autoFocus disabled={count > 1} placeholder={count > 1 ? 'przy kilku naraz — nadane automatycznie' : 'np. Bot główny'} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="col" style={{ gap: 6 }}>
        <span className="field-label">Portfel</span>
        <div className="seg">
          <button
            className={source === 'generate' ? 'on' : ''}
            onClick={() => setSource('generate')}
          >
            Utwórz nowy
          </button>
          <button
            className={source === 'import' ? 'on' : ''}
            onClick={() => {
              setSource('import');
              setCount(1);
            }}
          >
            Mam własny klucz
          </button>
        </div>
      </div>
      {source === 'generate' && (
        <div className="col" style={{ gap: 6 }}>
          <span className="field-label">Ile naraz</span>
          <div className="seg">
            {BATCH_SIZES.map((n) => (
              <button key={n} className={count === n ? 'on' : ''} onClick={() => setCount(n)}>
                {n}
              </button>
            ))}
          </div>
          {count > 1 && <span className="small faint">Utworzy {count} nowych portfeli pod rząd — aktywny zostanie ostatni, reszta trafi do rezerwy.</span>}
          {progress !== null && (
            <span className="small muted">
              Tworzę bota {progress} z {count}…
            </span>
          )}
        </div>
      )}
      {source === 'generate' ? (
        <div className="small muted">Aplikacja utworzy nowy portfel Solana i od razu zaszyfruje jego klucz. Dostaniesz adres, na który przelewasz SOL dla tego bota.</div>
      ) : (
        <>
          <div className="col" style={{ gap: 6 }}>
            <span className="field-label">Skąd jest ten portfel?</span>
            <SourcePicker value={origin} onChange={setOrigin} />
          </div>
          <textarea
            className="mono"
            rows={3}
            autoComplete="off"
            spellCheck={false}
            placeholder="Klucz PRYWATNY Solana (87–88 znaków base58 albo tablica JSON) — nie adres portfela"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <div className="small faint">
            <KeyHint origin={origin} />
          </div>
        </>
      )}
      {count === 1 && (
        <div className="col" style={{ gap: 6 }}>
          <span className="field-label">Logowanie pump.fun (opcjonalnie)</span>
          <div className="grid g2" style={{ gap: 10 }}>
            <input placeholder="Login / e-mail" autoComplete="off" spellCheck={false} value={pfLogin} onChange={(e) => setPfLogin(e.target.value)} />
            <input type="password" placeholder="Hasło" autoComplete="new-password" value={pfPassword} onChange={(e) => setPfPassword(e.target.value)} />
          </div>
          <span className="small faint">Zapisane przy tym bocie; hasło jest szyfrowane jak klucz portfela.</span>
        </div>
      )}
      {hasActive && (
        <div className="info-box small">
          {count > 1 ? (
            <>
              Aktywny zostanie <b>ostatni</b> z {count} nowych botów. Obecny aktywny bot i pozostałe nowe przejdą do rezerwy — ich klucze zostają, możesz do nich wrócić jednym
              kliknięciem.
            </>
          ) : (
            <>
              Nowy bot od razu stanie się <b>aktywny</b>. Obecny aktywny bot przejdzie do rezerwy — jego klucz zostaje, możesz do niego wrócić jednym kliknięciem.
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

function BotsTable({ account, onChange, onRefresh }: { account: AccountInfo; onChange: (a: AccountInfo) => void; onRefresh: () => Promise<unknown> }) {
  const wallet = useStore((st) => st.wallet);
  const evmChain = useStore((st) => st.settings.evm.chains.find((c) => c.enabled) ?? null);
  const liveActive = useStore((st) => st.session?.mode === 'live');
  const [names, setNames] = useState(loadNames);
  const [sources, setSources] = useState(loadSources);
  const [editSource, setEditSource] = useState<BotSourceId | null>(null);
  const [adding, setAdding] = useState(false);
  const [action, setAction] = useState<{ row: BotRow; type: 'key' | 'delete' | 'rename' | 'login' | 'phantom' } | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [rename, setRename] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const rows = buildRows(account);
  const selectableRows = rows.filter((r) => !(r.active && liveActive));
  const allSelected = selectableRows.length > 0 && selectableRows.every((r) => selected.has(r.key));
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(selectableRows.map((r) => r.key)));
  const toggleOne = (key: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const chainKey = (kind: WalletKind) => (kind === 'solana' ? 'solana' : (wallet.evm?.chain ?? evmChain?.key ?? 'robinhood'));
  const symbol = (kind: WalletKind) => (kind === 'solana' ? 'SOL' : (wallet.evm?.nativeSymbol ?? evmChain?.nativeSymbol ?? 'ETH'));
  const balance = (r: BotRow): number | null => {
    if (!r.active) return null;
    if (r.kind === 'solana') return wallet.address === r.address ? wallet.solBalance : null;
    return wallet.evm?.address?.toLowerCase() === r.address.toLowerCase() ? wallet.evm.nativeBalance : null;
  };
  const loginOf = (address: string) => (account.botLogins ?? []).find((l) => l.address === address);
  const nameOf = (r: BotRow) => names[r.address.toLowerCase()] ?? `Bot ${r.address.slice(0, 4)}`;
  const close = () => {
    setAction(null);
    setRevealed(null);
  };

  const activate = async (r: BotRow) => {
    const res = await api.post<{ account: AccountInfo; address: string }>('/api/account/change-wallet', { kind: r.kind, source: 'archive', archiveId: r.archiveId });
    onChange(res.account);
    toast('Bot jest teraz aktywny', 'ok');
  };

  const bulkDelete = async () => {
    const toDelete = rows.filter((r) => selected.has(r.key));
    for (const r of toDelete) {
      const url = r.active ? `/api/account/secrets/${r.kind === 'solana' ? 'wallet_private_key' : 'evm_private_key'}/delete` : `/api/account/wallet-archive/${r.archiveId}/delete`;
      // onChange od razu po każdym udanym usunięciu — błąd w środku serii nie gubi już wykonanych usunięć
      onChange(await api.post<AccountInfo>(url));
      setSelected((s) => {
        const n = new Set(s);
        n.delete(r.key);
        return n;
      });
    }
    setBulkDeleting(false);
    toast(`Usunięto ${toDelete.length} botów`, 'ok');
  };

  return (
    <Panel
      title={`Boty (${rows.length})`}
      flush
      actions={
        <>
          {selected.size > 0 && (
            <button className="btn btn-red btn-sm" disabled={liveActive} onClick={() => setBulkDeleting(true)}>
              Usuń zaznaczone ({selected.size})
            </button>
          )}
          <ActionButton className="btn-icon" onClick={onRefresh} title="Odśwież listę botów i salda">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M20 11a8 8 0 1 0-2.3 5.7" />
              <path d="M20 4v7h-7" />
            </svg>
            <span className="sr-only">Odśwież</span>
          </ActionButton>
          <button className="btn btn-primary" disabled={liveActive} onClick={() => setAdding(true)} title={liveActive ? 'Najpierw zakończ sesję live' : 'Utwórz albo zaimportuj portfel nowego bota'}>
          + Nowy bot
          </button>
        </>
      }
    >
      {rows.length ? (
        <div className="table-wrap" style={{ maxHeight: 'none' }}>
          <table className="bots-table">
            <thead>
              <tr>
                <th style={{ width: 28 }}>
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Zaznacz wszystkie" />
                </th>
                <th>Bot</th>
                <th>Źródło</th>
                <th>Adres portfela (Solana)</th>
                <th className="num">Saldo</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className={r.active ? 'bot-active' : ''}>
                  <td>
                    <input type="checkbox" checked={selected.has(r.key)} disabled={r.active && liveActive} onChange={() => toggleOne(r.key)} aria-label={`Zaznacz ${nameOf(r)}`} />
                  </td>
                  <td>
                    <div className="bot-name">
                      <span className="bot-avatar">
                        {nameOf(r).slice(0, 1).toUpperCase()}
                        {sources[r.address.toLowerCase()] && (
                          <span className="bot-avatar-src">
                            <SourceIcon id={sources[r.address.toLowerCase()]} size={16} />
                          </span>
                        )}
                      </span>
                      <span>
                        <b>{nameOf(r)}</b>
                        <button className="link-edit" title="Zmień nazwę i źródło" onClick={() => (setRename(names[r.address.toLowerCase()] ?? ''), setEditSource(sources[r.address.toLowerCase()] ?? null), setAction({ row: r, type: 'rename' }))}>
                          ✎
                        </button>
                        <div className="small faint">{r.active ? 'od' : 'w rezerwie od'} {fmtDateTime(r.since)}</div>
                        {loginOf(r.address) && <div className="small muted">pump.fun: {loginOf(r.address)!.login}</div>}
                      </span>
                    </div>
                  </td>
                  <td>
                    {sourceInfo(sources[r.address.toLowerCase()]) ? (
                      <span className="src-cell">
                        <SourceIcon id={sources[r.address.toLowerCase()]} size={20} />
                        {sourceInfo(sources[r.address.toLowerCase()])!.label}
                      </span>
                    ) : (
                      <button className="link-edit small" onClick={() => (setRename(names[r.address.toLowerCase()] ?? ''), setEditSource(null), setAction({ row: r, type: 'rename' }))}>
                        + ustaw
                      </button>
                    )}
                  </td>
                  <td>
                    <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                      <ExtLink className="mono" href={addressUrl(chainKey(r.kind), r.address, 'address')} title={r.address}>
                        {shortAddr(r.address)}
                      </ExtLink>
                      <button className="btn btn-ghost btn-sm" title="Kopiuj adres" onClick={() => void navigator.clipboard.writeText(r.address).then(() => toast('Skopiowano adres', 'ok'))}>
                        Kopiuj
                      </button>
                    </div>
                  </td>
                  <td className="num">{r.active ? fmtSol(balance(r), false, symbol(r.kind)) : <span className="faint">—</span>}</td>
                  <td>
                    {r.active ? (
                      <Badge tone="green" dot>
                        Aktywny
                      </Badge>
                    ) : (
                      <Badge tone="gray">W rezerwie</Badge>
                    )}
                  </td>
                  <td className="right">
                    <div className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                      {!r.active && (
                        <ActionButton className="btn-sm btn-primary" disabled={liveActive} onClick={() => activate(r)} title={liveActive ? 'Najpierw zakończ sesję live' : 'Ustaw tego bota jako aktywnego'}>
                          Ustaw jako aktywny
                        </ActionButton>
                      )}
                      <LoginButton source={sources[r.address.toLowerCase()]} address={r.address} onSetup={() => setAction({ row: r, type: 'phantom' })} />
                      <button className="btn btn-sm" title="Login i hasło do pump.fun dla tego bota" onClick={() => setAction({ row: r, type: 'login' })}>
                        pump.fun
                      </button>
                      <button className="btn btn-sm" onClick={() => setAction({ row: r, type: 'key' })}>
                        Klucz
                      </button>
                      <button className="btn btn-sm btn-ghost" disabled={r.active && liveActive} onClick={() => setAction({ row: r, type: 'delete' })}>
                        Usuń
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="bots-empty">
          <div className="bots-empty-title">Nie masz jeszcze żadnego bota</div>
          <div className="muted">Bot to osobny portfel, którym aplikacja handluje w trybie live. Utwórz pierwszego — zajmie to kilka sekund.</div>
          <button className="btn btn-primary btn-lg" onClick={() => setAdding(true)}>
            + Utwórz pierwszego bota
          </button>
        </div>
      )}
      <div className="bots-note small muted">
        Na każdej sieci <b>handluje aktywny bot</b>. Boty w rezerwie mają zachowane klucze — możesz do nich wrócić w dowolnej chwili. Zrób kopię klucza każdego bota (przycisk
        „Klucz”), zanim przelejesz na niego środki.
      </div>

      {adding && <NewBotModal account={account} onDone={onChange} onClose={() => setAdding(false)} />}

      {action?.type === 'rename' && (
        <Modal
          title="Edytuj bota"
          onClose={close}
          footer={
            <>
              <button className="btn" onClick={close}>
                Anuluj
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  saveName(action.row.address, rename);
                  if (editSource) saveSource(action.row.address, editSource);
                  setNames(loadNames());
                  setSources(loadSources());
                  close();
                }}
              >
                Zapisz
              </button>
            </>
          }
        >
          <label className="field">
            <span className="field-label">Nazwa</span>
            <input autoFocus value={rename} placeholder="np. Bot główny" onChange={(e) => setRename(e.target.value)} />
          </label>
          <div className="col" style={{ gap: 6 }}>
            <span className="field-label">Skąd jest ten portfel</span>
            {editSource === 'soldesk' ? (
              <span className="src-cell">
                <SourceIcon id="soldesk" size={20} /> {APP_SOURCE.label}
              </span>
            ) : (
              <SourcePicker value={editSource} onChange={setEditSource} />
            )}
          </div>
          <div className="small faint">Nazwa i źródło są zapisywane w tej przeglądarce.</div>
        </Modal>
      )}

      {action?.type === 'phantom' && (
        <PhantomLoginModal
          name={nameOf(action.row)}
          address={action.row.address}
          source={sources[action.row.address.toLowerCase()]}
          revealUrl={action.row.active ? '/api/account/secrets/wallet_private_key/reveal' : `/api/account/wallet-archive/${action.row.archiveId}/reveal`}
          onClose={close}
        />
      )}

      {action?.type === 'login' && <BotLoginModal address={action.row.address} title={nameOf(action.row)} current={loginOf(action.row.address) ?? null} onChange={onChange} onClose={close} />}

      {action?.type === 'key' && (
        <Modal title={`Klucz bota ${shortAddr(action.row.address)}`} onClose={close}>
          {revealed === null ? (
            <>
              <div className="small muted">Klucz przyda się do importu w Phantomie / MetaMasku (kopia zapasowa, wypłata środków). Upewnij się, że nikt nie patrzy na ekran.</div>
              <ActionButton
                className="btn-primary"
                onClick={async () => {
                  const r = action.row;
                  const url = r.active ? `/api/account/secrets/${r.kind === 'solana' ? 'wallet_private_key' : 'evm_private_key'}/reveal` : `/api/account/wallet-archive/${r.archiveId}/reveal`;
                  setRevealed((await api.post<{ value: string }>(url)).value);
                }}
              >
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

      {action?.type === 'delete' && (
        <Modal
          title={`Usuń bota ${shortAddr(action.row.address)}`}
          onClose={close}
          footer={
            <>
              <button className="btn" onClick={close}>
                Anuluj
              </button>
              <ActionButton
                className="btn-red"
                onClick={async () => {
                  const r = action.row;
                  const url = r.active ? `/api/account/secrets/${r.kind === 'solana' ? 'wallet_private_key' : 'evm_private_key'}/delete` : `/api/account/wallet-archive/${r.archiveId}/delete`;
                  onChange(await api.post<AccountInfo>(url));
                  close();
                }}
                success="Bot usunięty"
              >
                Usuń trwale
              </ActionButton>
            </>
          }
        >
          <div className="warn-box small">
            Aplikacja usunie klucz tego portfela. Jeśli są na nim środki, a nie masz własnej kopii klucza, <b>stracisz do nich dostęp</b>. Najpierw wypłać środki albo zapisz klucz
            (przycisk „Klucz”).
          </div>
        </Modal>
      )}

      {bulkDeleting && (
        <Modal
          title={`Usuń ${selected.size} botów`}
          onClose={() => setBulkDeleting(false)}
          footer={
            <>
              <button className="btn" onClick={() => setBulkDeleting(false)}>
                Anuluj
              </button>
              <ActionButton className="btn-red" onClick={bulkDelete} success="Boty usunięte">
                Usuń trwale ({selected.size})
              </ActionButton>
            </>
          }
        >
          <div className="warn-box small">
            Aplikacja usunie klucze wszystkich zaznaczonych portfeli. Jeśli są na nich środki, a nie masz własnych kopii kluczy, <b>stracisz do nich dostęp</b>. Najpierw wypłać
            środki albo zapisz klucze (przycisk „Klucz” przy każdym bocie).
          </div>
        </Modal>
      )}
    </Panel>
  );
}

/**
 * Dodatkowe portfele handlowe: bot otwiera pozycje z aktywnego bota i z włączonych portfeli poniżej.
 * Limit „Maks. pozycji na jeden portfel” (Ustawienia → Strategia) decyduje, ile pozycji naraz trafia na jeden portfel.
 */
function TradingWalletsTable({ account, onChange }: { account: AccountInfo; onChange: (a: AccountInfo) => void }) {
  const wallet = useStore((st) => st.wallet);
  const perWallet = useStore((st) => st.settings.trading.maxPositionsPerWallet);
  const maxOpen = useStore((st) => st.settings.trading.maxOpenPositions);
  const liveActive = useStore((st) => st.session?.mode === 'live');
  const [sources, setSources] = useState(loadSources);
  const [adding, setAdding] = useState(false);
  const [source, setSource] = useState<'generate' | 'import'>('generate');
  const [origin, setOrigin] = useState<BotSourceId | null>(null);
  const [label, setLabel] = useState('');
  const [key, setKey] = useState('');
  const [count, setCount] = useState<number>(1);
  const [progress, setProgress] = useState<number | null>(null);
  const [target, setTarget] = useState<{ wallet: TradingWallet; action: 'reveal' | 'delete' | 'rename' | 'phantom' } | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [rename, setRename] = useState('');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const list = (account.tradingWallets ?? []).filter((w) => w.kind === 'solana');
  const lockTitle = liveActive ? 'Najpierw zakończ sesję live' : undefined;
  const allSelected = list.length > 0 && list.every((w) => selected.has(w.id));
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(list.map((w) => w.id)));
  const toggleOne = (id: number) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const closeAdd = () => {
    setAdding(false);
    setLabel('');
    setKey('');
    setOrigin(null);
    setSource('generate');
    setCount(1);
  };
  const close = () => {
    setTarget(null);
    setRevealed(null);
  };

  const add = async () => {
    let acc = account;
    const created: TradingWallet[] = [];
    for (let i = 0; i < count; i++) {
      if (count > 1) setProgress(i + 1);
      const labelFor = count === 1 ? label.trim() || `Portfel ${list.length + 2}` : `Portfel ${list.length + 2 + i}`;
      const r = await api.post<{ account: AccountInfo; wallet: TradingWallet }>('/api/account/trading-wallets', {
        kind: 'solana',
        source,
        label: labelFor,
        ...(source === 'import' ? { privateKey: key } : {}),
      });
      acc = r.account;
      created.push(r.wallet);
      saveSource(r.wallet.address, source === 'import' ? origin : 'soldesk');
    }
    setProgress(null);
    setSources(loadSources());
    onChange(acc);
    closeAdd();
    toast(
      count === 1
        ? `Dodano portfel ${shortAddr(created[0]!.address)} — zasil go SOL, zanim bot z niego kupi`
        : `Dodano ${count} portfeli — zasil je SOL, zanim bot z nich kupi`,
      'ok',
      9000,
    );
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
      title={`Portfele handlowe (${list.length})`}
      flush
      actions={
        <>
          {selected.size > 0 && (
            <button className="btn btn-red btn-sm" disabled={liveActive} title={lockTitle} onClick={() => setBulkDeleting(true)}>
              Usuń zaznaczone ({selected.size})
            </button>
          )}
          <button className="btn btn-primary" disabled={liveActive} title={lockTitle ?? 'Dodaj portfel, z którego bot może równolegle otwierać pozycje'} onClick={() => setAdding(true)}>
            + Dodaj portfel
          </button>
        </>
      }
    >
      <div className="bots-note small muted" style={{ borderTop: 0, borderBottom: '1px solid var(--line)' }}>
        Bot otwiera pozycje z <b>aktywnego bota</b> i z <b>włączonych portfeli</b> poniżej; sprzedaż zawsze idzie z portfela, który pozycję otworzył. Teraz:{' '}
        {perWallet === 0 ? 'bez limitu pozycji na portfel' : `maks. ${perWallet} poz. na portfel`} · maks. {maxOpen} otwartych pozycji łącznie (Ustawienia → Strategia).
      </div>
      {list.length ? (
        <div className="table-wrap" style={{ maxHeight: 'none' }}>
          <table className="bots-table">
            <thead>
              <tr>
                <th style={{ width: 28 }}>
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Zaznacz wszystkie" />
                </th>
                <th>Portfel</th>
                <th>Źródło</th>
                <th>Adres</th>
                <th className="num">Saldo</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((w) => {
                const info = wallet.extra.find((x) => x.id === w.id);
                const src = sources[w.address.toLowerCase()];
                return (
                  <tr key={w.id} className={w.enabled ? 'bot-active' : ''}>
                    <td>
                      <input type="checkbox" checked={selected.has(w.id)} disabled={liveActive} onChange={() => toggleOne(w.id)} aria-label={`Zaznacz ${w.label || `Portfel #${w.id}`}`} />
                    </td>
                    <td>
                      <div className="bot-name">
                        <span className="bot-avatar">
                          {(w.label || 'P').slice(0, 1).toUpperCase()}
                          {src && (
                            <span className="bot-avatar-src">
                              <SourceIcon id={src} size={16} />
                            </span>
                          )}
                        </span>
                        <span>
                          <b>{w.label || `Portfel #${w.id}`}</b>
                          <button className="link-edit" title="Zmień nazwę" onClick={() => (setRename(w.label), setTarget({ wallet: w, action: 'rename' }))}>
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
                        <ExtLink className="mono" href={addressUrl('solana', w.address, 'address')} title={w.address}>
                          {shortAddr(w.address)}
                        </ExtLink>
                        <button className="btn btn-ghost btn-sm" title="Kopiuj adres" onClick={() => void navigator.clipboard.writeText(w.address).then(() => toast('Skopiowano adres', 'ok'))}>
                          Kopiuj
                        </button>
                      </div>
                      {info?.error && <div className="err-box small">{info.error}</div>}
                    </td>
                    <td className="num">{fmtSol(info?.nativeBalance ?? null, false, 'SOL')}</td>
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
      ) : (
        <div className="bots-empty" style={{ padding: '22px 16px' }}>
          <div className="muted">Brak dodatkowych portfeli — bot handluje tylko z aktywnego bota. Dodaj portfel, jeśli chcesz otwierać kilka pozycji z różnych portfeli naraz.</div>
        </div>
      )}

      {adding && (
        <Modal
          title="Dodaj portfel handlowy"
          onClose={closeAdd}
          footer={
            <>
              <button className="btn" onClick={closeAdd}>
                Anuluj
              </button>
              <ActionButton className="btn-primary" disabled={source === 'import' && (!key.trim() || !origin)} onClick={add}>
                {count > 1 ? `+ Dodaj ${count} portfeli` : '+ Dodaj portfel'}
              </ActionButton>
            </>
          }
        >
          <label className="field">
            <span className="field-label">Nazwa (opcjonalnie)</span>
            <input
              autoFocus
              disabled={count > 1}
              placeholder={count > 1 ? 'przy kilku naraz — nadane automatycznie' : `np. Portfel ${list.length + 2}`}
              value={label}
              maxLength={40}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <div className="col" style={{ gap: 6 }}>
            <span className="field-label">Portfel</span>
            <div className="seg">
              <button className={source === 'generate' ? 'on' : ''} onClick={() => setSource('generate')}>
                Utwórz nowy
              </button>
              <button
                className={source === 'import' ? 'on' : ''}
                onClick={() => {
                  setSource('import');
                  setCount(1);
                }}
              >
                Mam własny klucz
              </button>
            </div>
          </div>
          {source === 'generate' && (
            <div className="col" style={{ gap: 6 }}>
              <span className="field-label">Ile naraz</span>
              <div className="seg">
                {BATCH_SIZES.map((n) => (
                  <button key={n} className={count === n ? 'on' : ''} onClick={() => setCount(n)}>
                    {n}
                  </button>
                ))}
              </div>
              {count > 1 && <span className="small faint">Utworzy {count} nowych portfeli pod rząd.</span>}
              {progress !== null && (
                <span className="small muted">
                  Tworzę portfel {progress} z {count}…
                </span>
              )}
            </div>
          )}
          {source === 'generate' ? (
            <div className="small muted">Aplikacja utworzy nowy portfel Solana i zaszyfruje jego klucz. Przelej na niego SOL, zanim bot z niego kupi.</div>
          ) : (
            <>
              <div className="col" style={{ gap: 6 }}>
                <span className="field-label">Skąd jest ten portfel?</span>
                <SourcePicker value={origin} onChange={setOrigin} />
              </div>
              <textarea
                className="mono"
                rows={3}
                autoComplete="off"
                spellCheck={false}
                placeholder="Klucz PRYWATNY Solana (87–88 znaków base58 albo tablica JSON) — nie adres portfela"
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
              <div className="small faint">
                <KeyHint origin={origin} />
              </div>
            </>
          )}
        </Modal>
      )}

      {target?.action === 'rename' && (
        <Modal
          title="Nazwa portfela"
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
                  close();
                }}
              >
                Zapisz
              </ActionButton>
            </>
          }
        >
          <input autoFocus value={rename} maxLength={40} placeholder="np. Portfel 2" onChange={(e) => setRename(e.target.value)} />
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
                success="Portfel przeniesiony do archiwum"
              >
                Usuń z listy
              </ActionButton>
            </>
          }
        >
          <div className="info-box small">
            Portfel zniknie z listy handlowej, a jego klucz trafi do archiwum (dalej zaszyfrowany) — znajdziesz go wśród botów w rezerwie. Portfela z otwartą pozycją nie da się usunąć.
          </div>
        </Modal>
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
            Zaznaczone portfele znikną z listy handlowej, a ich klucze trafią do archiwum (dalej zaszyfrowane) — znajdziesz je wśród botów w rezerwie. Portfela z otwartą pozycją
            nie da się usunąć.
          </div>
        </Modal>
      )}
    </Panel>
  );
}

export function Account() {
  const [account, setAccount] = useState<AccountInfo | null>(null);
  useEffect(() => {
    void api.get<AccountInfo>('/api/account').then(setAccount).catch(() => undefined);
  }, []);

  if (!account) return <div className="muted">Ładowanie…</div>;
  return (
    <div className="big-ui">
      <PageHeader icon={PageIcons.user} title="Konta" desc="Twoje boty — każdy to osobny portfel Solana." />

      <BotsTable
        account={account}
        onChange={setAccount}
        onRefresh={async () => {
          await api.post('/api/wallet/refresh').catch(() => undefined);
          setAccount(await api.get<AccountInfo>('/api/account'));
        }}
      />

      <TradingWalletsTable account={account} onChange={setAccount} />
    </div>
  );
}
