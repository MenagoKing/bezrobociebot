import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import type { Browser, Page, ElementHandle } from 'puppeteer';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { formatZodError } from '../config/schema.ts';
import { env } from '../config/env.ts';
import { UserError } from '../core/util.ts';
import { parseTokenInput } from '../market/provider.ts';
import type { SolanaRpc } from '../solana/rpc.ts';
import { withCalloutHold, type CalloutHoldDeps } from './calloutPositionGuard.ts';

// ---------------------------------------------------------------------------
//  Obejście typów: `puppeteer-extra` nie eksportuje typów metod `use` i `launch`.
//  Rzutujemy cały moduł na `any` tylko w miejscu rejestracji pluginu i launch.
// ---------------------------------------------------------------------------
const puppeteerAny = puppeteer as any;
puppeteerAny.use(StealthPlugin());

// ---------------------------------------------------------------------------
//  Na Windows reguły kontroli aplikacji (np. Smart App Control) blokują
//  uruchomienie pobranej przez Puppeteera binarki Chromium jako niezaufanej.
//  System Chrome z Program Files jest podpisany i zaufany, więc używamy go,
//  jeśli jest zainstalowany — zamiast binarki z cache Puppeteera.
// ---------------------------------------------------------------------------
function findSystemChrome(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const candidates = [
    path.join(process.env['PROGRAMFILES'] ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['LOCALAPPDATA'] ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}
export const SYSTEM_CHROME = process.env.CHROME_PATH || findSystemChrome();

/**
 * Piaskownica Chrome zostaje włączona: przeglądarka otwiera obce strony z zalogowanym profilem, więc błąd w silniku
 * strony nie może dać dostępu do systemu. Wyłączamy ją tylko tam, gdzie Chrome bez niej nie wystartuje: proces
 * działa jako root na Linuksie albo jawnie ustawiono CALLOUT_NO_SANDBOX=1 (np. kontener bez user namespaces).
 */
export const NO_SANDBOX = process.env.CALLOUT_NO_SANDBOX === '1' || (process.platform === 'linux' && process.getuid?.() === 0);

/**
 * Zawsze bez okna (bez przełączania okno → tło) tylko tam, gdzie okna nie da się pokazać: Linux bez DISPLAY/Wayland.
 * Wtedy zalogować da się tylko profil zalogowany wcześniej na komputerze z ekranem. Wszędzie indziej konto loguje
 * się ręcznie w oknie, a potem samo przechodzi w tło — osobna zmienna (dawne CALLOUT_HEADLESS) nie jest potrzebna.
 */
export const DEFAULT_HEADLESS = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

/**
 * Proxy dla przeglądarek kont pump.fun (PUMP_PROXY w .env, np. socks5://127.0.0.1:1080 — tunel SSH do domowego łącza).
 * Cloudflare na pump.fun odcina adresy serwerowni (np. Contabo, HTTP 403 „Just a moment…”), z domowego IP strona działa.
 * Czytane przy każdym starcie Chrome, a nie przy imporcie modułu — .env może zostać wczytany później niż ten plik.
 */
export function pumpProxyArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const proxy = env.PUMP_PROXY?.trim();
  return proxy ? [`--proxy-server=${proxy}`] : [];
}

/**
 * Okna do ręcznego logowania obok siebie (CALLOUT_WINDOW_COLUMNS w .env, np. 2 — szeroki ekran serwera, na którym loguje
 * się kilka osób naraz): kolejne okno trafia do następnej kolumny o szerokości CALLOUT_WINDOW_WIDTH (domyślnie 1280 px),
 * zamiast w to samo miejsce co poprzednie. Bez tej zmiennej nic się nie zmienia — Chrome sam ustawia okno.
 * Dopisywane PO domyślnym --window-size (Chrome bierze ostatnią wartość).
 */
/**
 * Osobne ekrany serwera dla kilku osób (Xvnc :1, :2, :3 — każdy z własnym podglądem i kursorem): panel każdej osoby
 * wysyła numer jej ekranu (nagłówek x-soldesk-screen), a okno logowania otwiera się na tym ekranie. Numer spoza 1–9
 * albo ekran, którego nie ma (np. na Windows), = null — okno na domyślnym ekranie procesu, jak dotąd.
 */
export function screenDisplay(screen: unknown, exists: (n: number) => boolean = (n) => fs.existsSync(`/tmp/.X11-unix/X${n}`)): string | null {
  const n = Number(Array.isArray(screen) ? screen[0] : screen);
  if (!Number.isInteger(n) || n < 1 || n > 9) return null;
  return exists(n) ? `:${n}` : null;
}

/** Ekran osoby, która wysłała zapytanie z panelu (nagłówek x-soldesk-screen). */
export function requestDisplay(req: { headers: Record<string, unknown> }): string | null {
  return screenDisplay(req.headers['x-soldesk-screen']);
}

/** Ekrany dostępne na tym komputerze (1–9); podgląd ekranu n w przeglądarce: port 6079+n (noVNC na serwerze). */
export function availableScreens(exists: (n: number) => boolean = (n) => fs.existsSync(`/tmp/.X11-unix/X${n}`)): number[] {
  return [1, 2, 3, 4, 5, 6, 7, 8, 9].filter(exists);
}

/**
 * Ekran dla ukrytych okien kont w tle (GMGN: Cloudflare blokuje Chrome bez okna, więc konto działa w prawdziwym oknie
 * poza ekranem). Na Windows okno poza ekranem jest niewidoczne, ale na Linuksie menedżer okien (openbox) przesuwa je z
 * powrotem na ekran — wyskakiwało na ekranie 1, na którym ktoś akurat pracuje. Dlatego na serwerze takie okna idą na
 * osobny ekran, którego nikt nie ogląda (CALLOUT_HIDDEN_DISPLAY, np. „:99” — Xvfb). Brak ustawienia albo ten ekran nie
 * działa = null: domyślny ekran procesu, jak dotąd.
 */
export function hiddenWindowDisplay(env: NodeJS.ProcessEnv = process.env, exists: (n: number) => boolean = (n) => fs.existsSync(`/tmp/.X11-unix/X${n}`)): string | null {
  const m = /^:(\d{1,3})$/.exec(env.CALLOUT_HIDDEN_DISPLAY?.trim() ?? '');
  return m && exists(Number(m[1])) ? `:${m[1]}` : null;
}

let loginWindowSlot = 0;
export function loginWindowArgs(height: number, env: NodeJS.ProcessEnv = process.env): string[] {
  const columns = Number.parseInt(env.CALLOUT_WINDOW_COLUMNS ?? '', 10);
  if (!Number.isInteger(columns) || columns < 2) return [];
  const width = Number.parseInt(env.CALLOUT_WINDOW_WIDTH ?? '', 10) || 1280;
  const x = (loginWindowSlot++ % columns) * width;
  return [`--window-size=${width},${height}`, `--window-position=${x},0`];
}

/**
 * Ile przeglądarek kont może naraz startować w tle (wszystkie platformy razem). Po restarcie serwera kilkadziesiąt
 * zalogowanych kont startowało jednocześnie — setki procesów Chrome naraz przeciążały komputer. Reszta czeka w kolejce.
 */
export const BACKGROUND_START_LIMIT = 5;
/** Co ile naprawdę sprawdzać zalogowane konto w tle — każde sprawdzenie wczytuje stronę od nowa (między nimi about:blank). */
export const BACKGROUND_RECHECK_MS = 180_000;
let startingNow = 0;
const startWaiters: (() => void)[] = [];

export async function withStartSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (startingNow >= BACKGROUND_START_LIMIT) await new Promise<void>((r) => startWaiters.push(r));
  startingNow++;
  try {
    return await fn();
  } finally {
    startingNow--;
    startWaiters.shift()?.();
  }
}

/** Okienko „Have a referral or promo code?” (pump.fun) — klika „Skip”; true, gdy było i zostało zamknięte. */
async function skipPromoDialog(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const doc = (globalThis as any).document;
    const text: string = doc?.body?.innerText ?? '';
    if (!/referral or promo code|kod polecaj|kod promocyjny/i.test(text)) return false;
    const btn = [...doc.querySelectorAll('button')].find((b: any) => /^(skip|pomiń)$/i.test((b.textContent || '').trim()));
    if (!btn) return false;
    (btn as any).click();
    return true;
  });
}

// ---------------------------------------------------------------------------
//  Typy i stałe
// ---------------------------------------------------------------------------
/**
 * ready — callout widać na stronie po publikacji; unconfirmed — okienko się zamknęło, ale tekstu nie widać na stronie;
 * partial — publikacja nie doszła do końca (okno zostaje otwarte do dokończenia ręcznie); login_required — brak logowania.
 */
/** `duplicate`: konto ma już aktywny callout dla tego tokena (pump.fun: jeden na token) — trzeba innego konta */
export type CalloutOpenStatus = 'ready' | 'unconfirmed' | 'login_required' | 'partial' | 'no_funds' | 'no_position' | 'duplicate';
export type PumpLoginState = 'logged_in' | 'logged_out' | 'terms' | 'verification' | 'unknown' | 'closed';

export interface PumpLoginStatus {
  state: PumpLoginState;
  account: string | null;
  message: string;
  /** przeglądarka tego konta działa w tle (bez okna) — po ręcznym zalogowaniu */
  background?: boolean;
}

/**
 * Tryb przeglądarki konta: `window` — widoczne okno do ręcznego logowania (po „Zaloguj”); `background` — bez okna,
 * po wykryciu zalogowania; `forced` — zawsze bez okna (serwer bez ekranu).
 */
export type CalloutBrowserMode = 'window' | 'background' | 'forced';

/**
 * Czy przeglądarka konta nadal działa. Martwa = rozłączona albo zamknięta karta. NIE wnioskujemy tego z błędu
 * `page.title()`: w trakcie przekierowań logowania (Google → Privy → strona) kontekst strony na chwilę znika i title()
 * rzuca „Execution context was destroyed” — dawny test zamykał wtedy okno i uruchamiał je od nowa, przerywając
 * logowanie dokładnie w chwili jego zakończenia (sesja FOMO nie zdążyła się zapisać).
 */
export function browserAlive(browser: Pick<Browser, 'connected'> | null, page: Pick<Page, 'isClosed'> | null): boolean {
  return !!browser && !!page && browser.connected && !page.isClosed();
}

/** Po pierwszym „wylogowaniu” wykrytym w tle: za ile ponowne sprawdzenie, zanim zdejmiemy znacznik zalogowania. */
export const LOGOUT_CONFIRM_DELAY_MS = 2 * 60_000;

/**
 * Wylogowanie konta w tle musi się potwierdzić w dwóch kolejnych kontrolach. Jedna kontrola na przeciążonym serwerze
 * potrafiła przez 5 s widzieć „Sign in”, zanim strona przywróciła sesję — zdejmowała wtedy znacznik i konto (nadal
 * zalogowane) wypadało z pracy w tle na stałe (2026-12-08: 14 z 17 takich kont pump.fun było w rzeczywistości zalogowanych).
 * `applies` — kontrola w tle konta oznaczonego jako zalogowane; ręczne „Zaloguj” i okno logowania działają od razu.
 */
export function confirmLogout(suspected: boolean, state: string, applies: boolean): { hold: boolean; suspected: boolean } {
  if (state !== 'logged_out' || !applies) return { hold: false, suspected: false };
  return suspected ? { hold: false, suspected: false } : { hold: true, suspected: true };
}

/** Plik w profilu Chrome konta: „to konto zostało zalogowane ręcznie” — po restarcie serwera startujemy od razu w tle. */
export const LOGGED_IN_MARKER = '.soldesk-logged-in';

/** Znacznik zalogowania: data ostatniego potwierdzenia (czas modyfikacji pliku) i nazwa konta w drugiej linii. */
export function writeLoginMarker(profileDir: string, loggedIn: boolean, account?: string | null): void {
  const file = path.join(profileDir, LOGGED_IN_MARKER);
  try {
    if (loggedIn) fs.writeFileSync(file, `${new Date().toISOString()}\n${account ?? ''}`);
    else fs.rmSync(file, { force: true });
  } catch {}
}

export function hasLoginMarker(profileDir: string): boolean {
  return fs.existsSync(path.join(profileDir, LOGGED_IN_MARKER));
}

/** Kiedy ostatnio potwierdzono zalogowanie (ms) i jako kto — null, gdy konto nie jest oznaczone jako zalogowane. */
export function readLoginMarker(profileDir: string): { at: number; account: string | null } | null {
  const file = path.join(profileDir, LOGGED_IN_MARKER);
  try {
    const at = fs.statSync(file).mtimeMs;
    const account = fs.readFileSync(file, 'utf8').split('\n')[1]?.trim() || null;
    return { at, account };
  } catch {
    return null;
  }
}

/**
 * Cykl życia przeglądarek kont w tle. `ALWAYS_ON` (dawny sposób): Chrome każdego zalogowanego konta działa cały czas
 * (na about:blank) — przy ~120 kontach to 20–30 GB RAM. `ON_DEMAND`: Chrome startuje tylko do pracy (sprawdzenie,
 * callout, logowanie) i zamyka się po chwili bezczynności; logowanie zostaje w profilu na dysku, a panel pokazuje stan
 * z ostatniego sprawdzenia. Zużycie RAM zależy wtedy od liczby kont pracujących naraz, nie od liczby wszystkich kont.
 */
export interface BrowserLifecycle {
  /** zamknięcie Chrome konta w tle po tylu ms bez pracy (0 = nie zamykaj) */
  idleCloseMs: number;
  /** co ile naprawdę sprawdzać zalogowane konto w tle (+ losowo do `recheckJitterMs`) */
  recheckMs: number;
  recheckJitterMs: number;
  /** stan „zalogowany” po restarcie serwera wprost ze znacznika w profilu, bez uruchamiania Chrome */
  trustMarker: boolean;
}
export const ALWAYS_ON: BrowserLifecycle = { idleCloseMs: 0, recheckMs: BACKGROUND_RECHECK_MS, recheckJitterMs: 60_000, trustMarker: false };
export const ON_DEMAND: BrowserLifecycle = { idleCloseMs: 120_000, recheckMs: 45 * 60_000, recheckJitterMs: 15 * 60_000, trustMarker: true };
/**
 * Po samym sprawdzeniu w tle (bez calloutu i akcji użytkownika) Chrome zamyka się po tylu ms, a nie po idleCloseMs —
 * inaczej po restarcie, gdy sprawdza się wiele kont po kolei, działałyby naraz dziesiątki przeglądarek czekających
 * na zamknięcie. Wtedy naraz działa najwyżej tyle, ile przepuszcza kolejka startów (BACKGROUND_START_LIMIT).
 */
export const BACKGROUND_CHECK_CLOSE_MS = 5_000;
/** Konto w tle w stanie innym niż „zalogowany” (np. nieznany stan) — ponowna próba po tylu ms (tylko ON_DEMAND). */
export const BACKGROUND_RETRY_MS = 120_000;
/** Po restarcie konta, których sprawdzenie już minęło, sprawdzają się w ciągu tylu ms — nie wszystkie naraz. */
const STARTUP_SPREAD_MS = 10 * 60_000;

/** Termin kolejnego sprawdzenia konta w tle po wyniku `state`. */
export function nextCheckDelay(lc: BrowserLifecycle, state: string): number {
  if (state === 'logged_in' || lc.idleCloseMs === 0) return lc.recheckMs + Math.random() * lc.recheckJitterMs;
  return BACKGROUND_RETRY_MS + Math.random() * 30_000;
}

/** Termin pierwszego sprawdzenia po restarcie dla konta zalogowanego (znacznik z czasu `at`). */
export function firstCheckAt(lc: BrowserLifecycle, at: number, now = Date.now()): number {
  const due = at + lc.recheckMs + Math.random() * lc.recheckJitterMs;
  return due > now ? due : now + Math.random() * STARTUP_SPREAD_MS;
}

/**
 * Oszczędność pamięci ponad to, co puppeteer już wyłącza (sync, tłumacz, ruch w tle): bez zapasowego procesu strony
 * trzymanego „na zapas”, bez pamięci stron do „Wstecz” (strona zaparkowana na about:blank naprawdę zwalnia pamięć)
 * i bez wczytywania stron z wyprzedzeniem. Puppeteer łączy to z własnym --disable-features.
 */
export const LEAN_CHROME_ARGS = ['--disable-features=SpareRendererForSitePerProcess,BackForwardCache,Prerender2'];

/**
 * Podłączenie do WCIĄŻ DZIAŁAJĄCEGO Chrome tego profilu — osieroconego procesu sprzed restartu serwera (np. serwer
 * padł albo został zabity bez wywołania `close()`). Chrome przez cały czas działania trzyma w katalogu profilu
 * plik `DevToolsActivePort` z portem debugowania; jeśli się pod niego podłączymy, konto wraca zalogowane BEZ
 * ponownego uruchamiania Chrome — a więc i bez ryzyka `SingletonLock` (to dalej ta sama, jedyna przeglądarka na
 * tym profilu). Zwraca `null`, gdy pliku nie ma albo port już nie odpowiada (proces naprawdę martwy — wtedy
 * wywołujący uruchamia Chrome normalnie).
 */
export async function reconnectRunningChrome(profileDir: string): Promise<Browser | null> {
  let lines: string[];
  try {
    lines = fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').split('\n');
  } catch {
    return null;
  }
  const port = Number(lines[0]);
  const wsPath = lines[1]?.trim();
  if (!Number.isFinite(port) || !wsPath) return null;
  try {
    return await Promise.race([
      puppeteerAny.connect({ browserWSEndpoint: `ws://127.0.0.1:${port}${wsPath}`, defaultViewport: null }) as Promise<Browser>,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout łączenia z istniejącym Chrome')), 4000)),
    ]);
  } catch {
    return null;
  }
}

/** Stan konta w tle, gdy Chrome jest zamknięty do następnej pracy (ON_DEMAND). */
const IDLE_MESSAGE = 'Zalogowano na pump.fun — Chrome tego konta uruchamia się tylko do calloutu i sprawdzenia, poza tym jest zamknięty (oszczędza RAM).';

const TERMS_LABELS = ['Agree and continue', 'Zaakceptuj i kontynuuj'];
const HEADLESS_NOTE =
  ' Serwer nie ma ekranu, więc okna do logowania nie da się pokazać — zaloguj ten profil na komputerze z ekranem i skopiuj go na serwer.';
const BACKGROUND_NOTE = ' Kliknij „Zaloguj” przy tym portfelu — otworzy się okno Chrome do ręcznego logowania.';
function loginMessages(mode: CalloutBrowserMode): Record<PumpLoginState, string> {
  if (mode === 'background') {
    return {
      logged_in: 'Zalogowano na pump.fun — przeglądarka tego konta działa w tle.',
      logged_out: `To konto nie jest już zalogowane na pump.fun.${BACKGROUND_NOTE}`,
      terms: `pump.fun czeka na akceptację regulaminu.${BACKGROUND_NOTE}`,
      verification: `pump.fun pokazuje weryfikację „czy nie jesteś botem” (Cloudflare), której nie da się przejść w tle.${BACKGROUND_NOTE}`,
      unknown: `Nie udało się ustalić, czy to konto jest zalogowane na pump.fun.${BACKGROUND_NOTE}`,
      closed: 'Przeglądarka pump.fun nie jest uruchomiona.',
    };
  }
  const note = mode === 'forced' ? HEADLESS_NOTE : '';
  const after = mode === 'window' ? ' Po zalogowaniu okno samo się zamknie, a konto będzie działać w tle.' : '';
  return {
    logged_in: 'Zalogowano na pump.fun.',
    logged_out: `Nie jesteś zalogowany na pump.fun. Zaloguj się ręcznie w otwartym oknie Chrome.${after}${note}`,
    terms: `pump.fun czeka na akceptację regulaminu w otwartym oknie Chrome. Zaakceptuj go i zaloguj się ręcznie.${after}${note}`,
    verification: `pump.fun pokazuje weryfikację „czy nie jesteś botem” (Cloudflare). Przejdź ją w otwartym oknie Chrome.${after}${note}`,
    unknown: 'Nie udało się ustalić, czy jesteś zalogowany na pump.fun. Sprawdź okno Chrome i kliknij „Zaloguj” jeszcze raz.',
    closed: 'Okno pump.fun nie jest otwarte.',
  };
}

export interface CalloutOpenResult {
  status: CalloutOpenStatus;
  message: string;
  /** strona platformy kupiła przy tej publikacji pozycję (pump.fun „kup za”, FOMO za USDC) — po calloucie ją sprzedajemy */
  bought?: boolean;
  /** FOMO: pozycję spod calloutu bot sprzedał już na stronie (pieniądze wróciły do „cash”) — bez sprzedaży na łańcuchu */
  soldOnPage?: boolean;
  /** konto MA aktywny callout na tym tokenie (strona to napisała), nawet gdy aktualizacja się nie udała — kolejka: na koniec */
  liveCallout?: boolean;
}

/**
 * Przycisk „+” obok profilu (w kodzie strony to przycisk-ikona z etykietą dostępności „Create”, bez widocznego tekstu).
 * Po kliknięciu menu: „New coin”, „Go live”, „Callout”, „Post bounty”.
 */
const CREATE_NAME = /^(create|utwórz|stwórz|\+)$/i;
const CALLOUT_LABELS = ['Callout'];
/** okienko calloutu: konto ma już aktywny callout dla tego tokena */
const LIVE_CALLOUT_RE = /already have a live callout|already have an active|active callout for|masz już aktywne ogłoszenie|aktywne ogłoszenie dla/i;
/** okienko calloutu: strona podaje, ile tokena konto posiada (poniżej wymaganego $1) */
const HOLDING_LAG_RE = /posiadasz \$|you (currently )?(hold|own|have) \$/i;
/** przycisk w okienku calloutu, który otwiera aktualizację istniejącego calloutu */
const UPDATE_OPEN_RE = /^(update your callout|post an update|update callout|zaktualizuj swoje ogłoszenie|zaktualizuj ogłoszenie|opublikuj aktualizację)$/i;
/**
 * Pole w okienku aktualizacji calloutu (10.12, zrzut pimp__chimp): „Update your callout and alert your followers”.
 * UWAGA: przycisk „Add an update” w panelu handlu to NIE to — tamten tekst wychodzi dopiero przy następnym zakupie
 * („Posts as an update to your callout the moment your buy confirms”), więc bot go nie używa.
 */
const UPDATE_FIELD_HINT_RE = /update your callout|alert your followers|zaktualizuj/i;

/** Widoczne, edytowalne pole aktualizacji — po opisie (placeholder/aria), także gdy strona użyła tego samego elementu. */
async function findUpdateField(page: Page): Promise<ElementHandle | null> {
  const handle = await page.evaluateHandle(
    (sel: string, src: string) => {
      const re = new RegExp(src, 'i');
      const hint = (el: any) => `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-placeholder') || ''}`;
      return (
        [...(globalThis as any).document.querySelectorAll(sel)].find(
          (el: any) => el.getClientRects().length > 0 && !el.disabled && !el.readOnly && re.test(hint(el)),
        ) ?? null
      );
    },
    FIELD_SEL,
    UPDATE_FIELD_HINT_RE.source,
  );
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}
/** przycisk wysłania aktualizacji (w okienku aktualizacji) — tu „Update” jest właściwym przyciskiem */
const UPDATE_SUBMIT_RE = /^(post|post update|update|publish|share|send|submit|opublikuj|zaktualizuj|wyślij|ogłoś|call)(\s+\$?\S{1,24})?$/i;

/** pump.fun pozwala opublikować callout tylko portfelowi, który ma co najmniej tyle (USD) danego tokena. */
export const PUMP_MIN_POSITION_USD = 1;
/** jak długo strona czeka, aż pump.fun zobaczy pozycję kupioną przez bota z portfela BNB konta */
export const PUMP_PREFUNDED_WAIT_MS = 60_000;
/** Górny limit jednego zakupu z panelu — zabezpieczenie przed pomyłką w kwocie. */
export const PUMP_MAX_BUY_USD = 100;

/**
 * Wartość posiadanych tokenów w USD: saldo z blockchaina (konta tokena portfela) × cena z DexScreener.
 * Null, gdy ceny nie da się ustalić — wtedy bot nie zgaduje i niczego nie kupuje.
 * fallbackPriceUsd: cena, gdy DexScreener jeszcze nie zna tokena (świeży token — krzywa pump.fun z RPC).
 */
export async function tokenHoldingsUsd(
  rpc: Pick<SolanaRpc, 'getTokenBalance'>,
  owner: string,
  mint: string,
  fallbackPriceUsd?: (mint: string) => Promise<number | null>,
): Promise<number | null> {
  const bal = await rpc.getTokenBalance(owner, mint);
  if (!(bal.ui > 0)) return 0;
  const fallback = async () => {
    const price = fallbackPriceUsd ? await fallbackPriceUsd(mint).catch(() => null) : null;
    return price && price > 0 ? bal.ui * price : null;
  };
  const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  if (!res?.ok) return fallback();
  const data = (await res.json()) as { pairs?: { chainId?: string; priceUsd?: string; liquidity?: { usd?: number } }[] | null };
  const pairs = (data.pairs ?? []).filter((p) => p.chainId === 'solana' && Number(p.priceUsd) > 0);
  if (!pairs.length) return fallback();
  pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  return bal.ui * Number(pairs[0]!.priceUsd);
}

/** Przycisk „+” (Create) obok profilu — po etykiecie dostępności albo tekście, tylko widoczny. */
async function findCreateButton(page: Page): Promise<ElementHandle | null> {
  const handle = await page.evaluateHandle((src: string) => {
    const re = new RegExp(src, 'i');
    const g: any = globalThis as any;
    const visible = (el: any) => {
      const r = el.getBoundingClientRect();
      const st = g.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    return (
      [...g.document.querySelectorAll('button, a, [role="button"]')].find((el: any) => {
        const name = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim();
        return visible(el) && re.test(name);
      }) ?? null
    );
  }, CREATE_NAME.source);
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

/** Pole kwoty zakupu w panelu handlu („Wprowadź kwotę w USD” / „Enter amount in USD”). */
async function findUsdAmountInput(page: Page): Promise<ElementHandle | null> {
  const handle = await page.evaluateHandle(() => {
    const g: any = globalThis as any;
    return (
      [...g.document.querySelectorAll('input')].find((i: any) => {
        const r = i.getBoundingClientRect();
        const hint = `${i.getAttribute('aria-label') || ''} ${i.getAttribute('placeholder') || ''}`;
        return r.width > 0 && r.height > 0 && !i.disabled && /usd/i.test(hint) && /kwot|amount|usd/i.test(hint);
      }) ?? null
    );
  });
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

/**
 * Przyciski panelu handlu wokół pola kwoty: zakładka „Kup/Buy” (nad polem) i przycisk wykonania zakupu (pod polem —
 * najszerszy, z tekstem; bez szybkich zakupów „$25/$100”, procentów i ikon).
 */
async function findTradeButtons(input: ElementHandle): Promise<{ tab: ElementHandle | null; submit: ElementHandle | null }> {
  const tab = await input.evaluateHandle((inp: any) => {
    const ir = inp.getBoundingClientRect();
    let c = inp.parentElement;
    for (let i = 0; i < 8 && c; i++, c = c.parentElement) {
      const t = [...c.querySelectorAll('button')].find((b: any) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.bottom <= ir.top + 2 && /^(kup|buy)$/i.test((b.textContent || '').trim());
      });
      if (t) return t;
    }
    return null;
  });
  const submit = await input.evaluateHandle((inp: any) => {
    const ir = inp.getBoundingClientRect();
    let c = inp.parentElement;
    for (let i = 0; i < 8 && c; i++, c = c.parentElement) {
      const cands = [...c.querySelectorAll('button')].filter((b: any) => {
        const r = b.getBoundingClientRect();
        const t = (b.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = b.getAttribute('aria-label') || '';
        // bez przycisków calloutu: pod panelem kupna pump.fun pokazuje szeroki „Add your callout” — był brany za zakup
        return r.width > 0 && r.top >= ir.bottom - 2 && t && !/%$/.test(t) && !/^\$\s?\d/.test(t) && !/szybkie kupno|quick buy|edytuj|edit/i.test(aria) && !/callout|ogłoszen/i.test(t);
      }) as any[];
      if (cands.length) {
        // najpierw przycisk, który wprost mówi o zakupie; dopiero potem najszerszy
        const named = cands.filter((b: any) => /^(kup|buy|place trade|zamień|swap|trade)\b/i.test((b.textContent || '').replace(/\s+/g, ' ').trim()));
        const pool = named.length ? named : cands;
        pool.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width);
        return pool[0];
      }
    }
    return null;
  });
  const asEl = async (h: Awaited<ReturnType<ElementHandle['evaluateHandle']>>) => {
    const el = h.asElement();
    if (!el) {
      await h.dispose();
      return null;
    }
    return el as ElementHandle;
  };
  return { tab: await asEl(tab), submit: await asEl(submit) };
}

/** Po kliknięciu zakupu strona może pokazać okienko potwierdzenia — klikamy w nim potwierdzenie (tylko w okienku). */
async function confirmTradeDialogIfAny(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const g: any = globalThis as any;
    const dialog = [...g.document.querySelectorAll('[role="dialog"], dialog')].find((d: any) => d.getClientRects().length > 0) as any;
    if (!dialog) return false;
    const btn = [...dialog.querySelectorAll('button')].find(
      (b: any) => b.getClientRects().length > 0 && !b.disabled && /^(confirm|potwierdź|kup|buy|place trade)\b/i.test((b.textContent || '').trim()),
    ) as any;
    if (!btn) return false;
    btn.click();
    return true;
  });
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const SIGN_IN_LABELS = ['Sign in', 'Log in', 'Zaloguj'];
/** przyciski, które pump.fun pokazuje tylko zalogowanemu */
const LOGGED_IN_LABELS = ['Deposit', 'Wpłać'];
const COOKIE_ACCEPT_LABELS = ['Accept all', 'Akceptuj wszystko', 'Accept', 'Akceptuję'];
/**
 * Przycisk wysłania szukany WYŁĄCZNIE w okienku, w którym jest pole tekstu — nigdy na całej stronie, bo tam są też
 * „Share” (udostępnij token) i pozycja menu „Callout”, których kliknięcie wcześniej zgłaszało fałszywy sukces.
 */
/**
 * Etykieta przycisku publikacji. pump.fun dopisuje do niej ticker tokena: po polsku „Ogłoś $SQL”, po angielsku
 * (najpewniej) „Call out $SQL” / „Post $SQL”. Pasuje tylko początek etykiety + opcjonalny ticker — dzięki temu
 * „Zaktualizuj swoje ogłoszenie”, „Pobierz aplikację” czy „Skanuj kod” w tym samym okienku nie pasują.
 */
const PUBLISH_RE = /^(ogłoś|opublikuj|publikuj|wyślij|zatwierdź|post|post callout|publish|announce|call|call ?out|submit|send)(\s+\$?\S{1,24})?$/i;
/**
 * Zapasowo: przycisk, którego etykieta KOŃCZY SIĘ tickerem tokena („Call $SWOLF”, „Ogłoś $SQL” — w każdej wersji
 * językowej pump.fun przycisk publikacji ma ticker na końcu). Bez „Update/Zaktualizuj…” (aktualizacja starego calloutu).
 */
const TICKER_BUTTON_RE = /^(?!(zaktualizuj|update|edit|edytuj|buy|kup|sell|sprzedaj)\b)\S.{0,30}\s\$[A-Za-z0-9]{1,16}$/i;

/**
 * Powód z komunikatu bez wskazówek „kliknij/wklej ręcznie”, „okno jest otwarte” (w tle nie były prawdziwe, a okno i tak
 * zaraz się otworzy). Szczegóły, np. „Pole: …”, „Przyciski obok pola: …”, zostają — po nich widać, co bot zastał.
 */
export function leadSentence(message: string): string {
  const sentences = message.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  // usuwamy tylko zdania-instrukcje (zaczynające się od „Kliknij…”, „Wklej…”, „Okno … otwarte…”); zdania z powodem albo
  // ostrzeżeniem (np. „Nie kupuję drugi raz — sprawdź, czy zakup przeszedł…”) zostają
  const kept = sentences.filter((s) => !/^(kliknij|wklej|dokończ|wpisz|sprawdź okno|sprawdź w oknie|okno\b[^.]*otwarte)/i.test(s));
  const out = (kept.length ? kept : [message.split(/(?<=\.)\s|\s—\s/)[0]!]).join(' ').trim();
  return /[.!?]$/.test(out) ? out : `${out}.`;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
//  Helpery z `ElementHandle` (bez `Element`, który nie istnieje w tsconfig serwera)
// ---------------------------------------------------------------------------
async function firstVisible(page: Page, selector: string): Promise<ElementHandle | null> {
  const elements = await page.$$(selector);
  for (const el of elements) {
    try {
      if (await el.isIntersectingViewport()) return el;
    } catch {}
  }
  return null;
}

export async function waitVisible(page: Page, selector: string, ms: number): Promise<ElementHandle | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const el = await firstVisible(page, selector);
    if (el) return el;
    await sleep(250);
  }
  return null;
}

/**
 * Pierwszy WIDOCZNY przycisk o dokładnie takim tekście (etykiety w kolejności ważności). Strony trzymają ukryte kopie
 * przycisków (np. menu na telefon) — kliknięcie ukrytej kończyło się błędem Puppeteera „Node is either not clickable
 * or not an Element”, więc niewidoczne pomijamy.
 */
async function findButtonWithText(page: Page, labels: string[]): Promise<ElementHandle | null> {
  const handle = await page.evaluateHandle((wanted: string[]) => {
    const g: any = globalThis as any;
    const els = [...g.document.querySelectorAll('button, a, [role="button"], [role="menuitem"]')] as any[];
    const visible = (el: any) => {
      const r = el.getBoundingClientRect();
      const st = g.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && st.pointerEvents !== 'none';
    };
    for (const label of wanted) {
      const match = els.find((el) => (el.textContent || '').trim() === label && visible(el));
      if (match) return match;
    }
    return null;
  }, labels);
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

/**
 * Kliknięcie elementu: najpierw jak użytkownik (mysz w środku elementu), a gdy Puppeteer nie może wyliczyć punktu
 * kliknięcia (element zasłonięty, poza ekranem, animowany) — przewinięcie do niego i kliknięcie przez stronę.
 * Zawsze jedno kliknięcie: drugi sposób tylko wtedy, gdy pierwszy w ogóle się nie wykonał.
 */
export async function clickElement(el: ElementHandle): Promise<void> {
  try {
    await el.click();
  } catch {
    await el.evaluate((n: any) => {
      n.scrollIntoView?.({ block: 'center' });
      n.click();
    });
  }
}

/** Ustawia kursor w polu tekstu (do pisania), z tym samym zapasowym sposobem co `clickElement`. */
export async function focusField(el: ElementHandle): Promise<void> {
  try {
    await el.click();
  } catch {
    await el.evaluate((n: any) => {
      n.scrollIntoView?.({ block: 'center' });
      n.focus();
    });
  }
}

/** Klika pierwszy pasujący, widoczny przycisk — tylko dla akcji zainicjowanych wprost przez użytkownika (patrz `readLogin`). */
/** Czas na rozpoznanie strony przed publikacją: przeglądarka konta w tle startuje na zimno, ciężka strona renderuje się dłużej. */
export const PUBLISH_LOGIN_WAIT_MS = 30_000;
const DEBUG_KEEP = 60;

/**
 * Zapis tego, co strona pokazywała w chwili porażki calloutu: zrzut ekranu + adres, tytuł, widoczne przyciski i teksty
 * okienek (data/callout-debug). Bez tego przyczynę trzeba było zgadywać. Zwraca nazwę pliku zrzutu albo null.
 */
export async function saveCalloutDebug(page: Page, profileDir: string, site: string, step: string, reason: string): Promise<string | null> {
  try {
    const dir = path.join(env.dataDir, 'callout-debug');
    fs.mkdirSync(dir, { recursive: true });
    const base = `${new Date().toISOString().replace(/[:.]/g, '-')}-${site}-${path.basename(profileDir).slice(0, 8)}-${step}`;
    const info = await page
      .evaluate(() => {
        const g: any = globalThis as any;
        const vis = (el: any) => {
          const r = el.getBoundingClientRect();
          const st = g.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        };
        const txt = (el: any) => (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        return {
          url: g.location.href,
          title: g.document.title,
          size: `${g.innerWidth}x${g.innerHeight}`,
          header: !!g.document.querySelector('header, nav'),
          buttons: [...new Set([...g.document.querySelectorAll('button, a, [role="button"], [role="menuitem"]')].filter(vis).map(txt).filter(Boolean))].slice(0, 80),
          dialogs: [...g.document.querySelectorAll('[role="dialog"], [role="menu"], [aria-modal="true"], dialog')].filter(vis).map((d: any) => d.innerText.replace(/\s+/g, ' ').slice(0, 600)),
          // komunikaty strony (powiadomienia, błędy) — np. powód odrzucenia postu
          alerts: [...g.document.querySelectorAll('[role="alert"], [role="status"], [aria-live], [data-sonner-toast], [class*="toast" i]')]
            .filter(vis)
            .map((d: any) => (d.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300))
            .filter(Boolean),
        };
      })
      .catch((err: unknown) => ({ error: String(err) }));
    fs.writeFileSync(path.join(dir, `${base}.json`), JSON.stringify({ at: new Date().toISOString(), site, step, reason, ...info }, null, 2));
    await page.screenshot({ path: path.join(dir, `${base}.png`) }).catch(() => undefined);
    const files = fs.readdirSync(dir).sort();
    for (const f of files.slice(0, Math.max(0, files.length - DEBUG_KEEP * 2))) fs.rmSync(path.join(dir, f), { force: true });
    return `callout-debug/${base}.png`;
  } catch {
    return null;
  }
}

/**
 * Pozycja menu o danej nazwie (np. „Callout” po kliknięciu „+”): dowolny widoczny element, którego tekst to ta nazwa
 * albo zaczyna się od niej (pozycje menu mają często ikonę i opis pod nazwą), bez wielkości liter. Klikany jest
 * najbliższy klikalny przodek. Czeka do `waitMs` — menu otwiera się z animacją.
 */
export async function findMenuOption(page: Page, name: string, waitMs = 6000): Promise<ElementHandle | null> {
  const end = Date.now() + waitMs;
  for (;;) {
    const handle = await page.evaluateHandle((wanted: string) => {
      const g: any = globalThis as any;
      const want = wanted.toLowerCase();
      const vis = (el: any) => {
        const r = el.getBoundingClientRect();
        const st = g.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && st.pointerEvents !== 'none';
      };
      const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
      let best: any = null;
      for (const el of g.document.querySelectorAll('body *') as any) {
        if (!vis(el)) continue;
        const own = norm([...el.childNodes].filter((n: any) => n.nodeType === 3).map((n: any) => n.textContent).join(' '));
        const all = norm(el.textContent || '');
        const exactOwn = own === want;
        const starts = all === want || (all.startsWith(want + ' ') && all.length <= want.length + 120) || (all.startsWith(want) && all.length <= want.length + 120 && !/[a-z0-9]/.test(all[want.length] ?? ''));
        if (!exactOwn && !starts) continue;
        // najmniejszy pasujący element (sama nazwa), potem jego klikalny przodek
        if (!best || best.contains(el)) best = el;
      }
      if (!best) return null;
      return best.closest('button, a, [role="menuitem"], [role="button"], [role="option"], [tabindex]') ?? best;
    }, name);
    const el = handle.asElement();
    if (el) return el as ElementHandle;
    await handle.dispose();
    if (Date.now() >= end) return null;
    await sleep(250);
  }
}

export async function clickButtonWithText(page: Page, labels: string[]): Promise<boolean> {
  const el = await findButtonWithText(page, labels);
  if (!el) return false;
  await clickElement(el);
  return true;
}

/** Samo sprawdzenie, czy przycisk jest widoczny — bez klikania (bezpieczne do cyklicznego odpytywania w tle). */
export async function hasButtonWithText(page: Page, labels: string[]): Promise<boolean> {
  return (await findButtonWithText(page, labels)) !== null;
}

/**
 * Przycisk wysłania w okienku, które zawiera pole tekstu: najbliższy przodek pola z przyciskiem o jednej z etykiet
 * (dokładny tekst, bez wielkości liter), a gdy takiego nie ma — przycisk type="submit" w tym samym formularzu/okienku.
 * Zwraca null, gdy w okienku nie ma nic pasującego (wtedy nie klikamy niczego poza nim).
 */
const SEEN_FIELD = 'data-soldesk-before';
const FIELD_SEL = 'textarea, [contenteditable="true"], [contenteditable=""], input[type="text"], input:not([type])';
/** Okienko na stronie: dialog z ARIA albo element `dialog`. */
const DIALOG_SEL = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog';

/** Oznacza pola tekstu widoczne przed otwarciem okienka calloutu (np. komentarze, wyszukiwarka) — potem je pomijamy. */
async function markPageFields(page: Page): Promise<void> {
  await page.evaluate(
    (sel: string, attr: string) => {
      const g: any = globalThis as any;
      for (const el of g.document.querySelectorAll(sel)) {
        if (el.getClientRects().length > 0) el.setAttribute(attr, '1');
      }
    },
    FIELD_SEL,
    SEEN_FIELD,
  );
}

/**
 * Pole tekstu okienka calloutu: tylko pola, które pojawiły się PO kliknięciu „+” → Callout (bez znacznika z
 * `markPageFields`). Najpierw pole w okienku (dialog), potem z podpowiedzią o ogłoszeniu/calloucie, potem dowolne nowe.
 */
async function findCalloutField(page: Page): Promise<ElementHandle | null> {
  const handle = await page.evaluateHandle(
    (sel: string, attr: string, dialogSel: string) => {
      const g: any = globalThis as any;
      const fresh = [...g.document.querySelectorAll(sel)].filter(
        (el: any) => el.getClientRects().length > 0 && !el.disabled && !el.readOnly && !el.hasAttribute(attr),
      ) as any[];
      const hint = (el: any) => `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-placeholder') || ''}`;
      return (
        fresh.find((el) => el.closest(dialogSel)) ??
        fresh.find((el) => /ogłoszeni|callout|announce|obserwuj|follower|thesis|share|napisz|write/i.test(hint(el))) ??
        fresh.find((el) => el.tagName === 'TEXTAREA' || el.isContentEditable) ??
        null
      );
    },
    FIELD_SEL,
    SEEN_FIELD,
    DIALOG_SEL,
  );
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

/**
 * Przycisk publikacji w okienku z polem tekstu: od pola w górę, aż do granicy okienka (dialog), szukamy przycisku z
 * pasującą etykietą (np. „Ogłoś $SQL”), a gdy go nie ma — type="submit". Granicą jest tylko okienko, NIE formularz:
 * pole bywa w formularzu, a przycisk w stopce okienka poza nim. Zwraca też przycisk NIEAKTYWNY — wołający sprawdza to
 * sam i podaje powód, zamiast mówić, że przycisku nie ma.
 */
async function findSubmitNear(field: ElementHandle): Promise<ElementHandle | null> {
  const handle = await field.evaluateHandle(
    (node: any, src: string, dialogSel: string, tickerSrc: string) => {
      const re = new RegExp(src, 'i');
      const tickerRe = new RegExp(tickerSrc, 'i');
      // bez znaków z czcionek ikon i niewidocznych; gdy po nich nic nie zostaje — nazwa z aria-label
      const label = (b: any) =>
        (String(b.textContent || b.value || '').replace(/[-​-‍﻿]/g, '').trim() || String(b.getAttribute('aria-label') || ''))
          .normalize('NFC')
          .replace(/\s+/g, ' ')
          .trim();
      const shown = (el: any) => !!el && el.getClientRects().length > 0;
      let scope = node.parentElement;
      while (scope) {
        const buttons = [...scope.querySelectorAll('button, [role="button"], input[type="submit"], a, [tabindex]')].filter(shown);
        const byLabel = buttons.find((b: any) => re.test(label(b))) ?? buttons.find((b: any) => tickerRe.test(label(b)));
        if (byLabel) return byLabel;
        const submit = buttons.find((b: any) => (b.getAttribute('type') || '').toLowerCase() === 'submit');
        if (submit) return submit;
        // nie wychodzimy poza okienko z polem — dalej jest już reszta strony
        if (scope.matches?.(dialogSel)) break;
        scope = scope.parentElement;
      }
      return null;
    },
    PUBLISH_RE.source,
    DIALOG_SEL,
    TICKER_BUTTON_RE.source,
  );
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

/**
 * Co bot widzi wokół pola: etykiety widocznych przycisków, tekst okienka i opis samego pola (do komunikatu, gdy czegoś
 * nie ma albo jest nieaktywne — żeby było wiadomo, czy pole jest w okienku calloutu, czy gdzie indziej).
 */
async function dialogInfo(field: ElementHandle): Promise<{ buttons: string[]; text: string; field: string }> {
  return field
    .evaluate((node: any, dialogSel: string) => {
      const dialog = node.closest(dialogSel);
      let box = dialog;
      if (!box) {
        box = node;
        for (let i = 0; i < 6 && box.parentElement; i++) box = box.parentElement;
      }
      const buttons = [...box.querySelectorAll('button, [role="button"]')]
        .filter((b: any) => b.getClientRects().length > 0)
        .map((b: any) => (b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 20);
      const ph = node.getAttribute('placeholder') || node.getAttribute('aria-label') || '';
      const fieldDesc = `${node.tagName.toLowerCase()}${ph ? ` „${ph.slice(0, 60)}”` : ''}${dialog ? ', w okienku' : ', poza okienkiem'}`;
      return { buttons, text: String(box.innerText || '').replace(/\s+/g, ' ').slice(0, 2000), field: fieldDesc };
    }, DIALOG_SEL)
    .catch(() => ({ buttons: [] as string[], text: '', field: '' }));
}

/** etykiety przycisku dodania zdjęcia w okienku calloutu (ikonka w lewym dolnym rogu) */
const IMAGE_BUTTON_RE = /photo|image|picture|media|obraz|zdj[eę]|foto|gallery|galeri|upload|attach|za[łl][aą]cz|dodaj plik/i;

/** Liczba podglądów (img/video) w okienku z polem — po dodaniu zdjęcia rośnie. */
async function previewCount(field: ElementHandle): Promise<number> {
  return field
    .evaluate((node: any, dialogSel: string) => {
      let box = node.closest(dialogSel);
      if (!box) {
        box = node;
        for (let i = 0; i < 6 && box.parentElement; i++) box = box.parentElement;
      }
      return box.querySelectorAll('img, video').length;
    }, DIALOG_SEL)
    .catch(() => 0);
}

/**
 * Przycisk zdjęcia w okienku z polem: po etykiecie (aria-label/title), a gdy żadna nie pasuje — pierwsza od lewej
 * ikonka bez tekstu w najniższym rzędzie poniżej pola (na pump.fun: zdjęcie, mikrofon, ankieta, naklejki).
 */
async function findImageButton(field: ElementHandle): Promise<ElementHandle | null> {
  const handle = await field.evaluateHandle(
    (node: any, dialogSel: string, src: string) => {
      const re = new RegExp(src, 'i');
      let box = node.closest(dialogSel);
      if (!box) {
        box = node;
        for (let i = 0; i < 6 && box.parentElement; i++) box = box.parentElement;
      }
      const buttons = [...box.querySelectorAll('button, [role="button"]')].filter((b: any) => b.getClientRects().length > 0 && !b.disabled) as any[];
      const name = (b: any) => `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.getAttribute('data-tooltip') || ''}`;
      const byLabel = buttons.find((b) => re.test(name(b)));
      if (byLabel) return byLabel;
      const fieldBottom = node.getBoundingClientRect().bottom;
      const icons = buttons
        .filter((b) => !String(b.textContent || '').replace(/\s+/g, '').length && b.querySelector('svg, img'))
        .map((b) => ({ b, r: b.getBoundingClientRect() }))
        .filter((x) => x.r.top >= fieldBottom);
      if (icons.length === 0) return null;
      const lowest = Math.max(...icons.map((x) => x.r.top));
      return icons.filter((x) => Math.abs(x.r.top - lowest) < 12).sort((a, b) => a.r.left - b.r.left)[0]!.b;
    },
    DIALOG_SEL,
    IMAGE_BUTTON_RE.source,
  );
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

/**
 * Dołącza zdjęcie do okienka calloutu: kliknięcie ikonki zdjęcia → wybór pliku (okno wyboru plików przechwytuje
 * Puppeteer), a gdy okno się nie pokaże — ukryte pole input[type=file] okienka. Sukces dopiero, gdy w okienku pojawi
 * się podgląd. Zwraca null przy sukcesie, inaczej powód (callout idzie wtedy bez zdjęcia).
 */
export async function attachImage(page: Page, field: ElementHandle, file: string, waitMs = 15_000): Promise<string | null> {
  const before = await previewCount(field);
  let sent = false;
  const button = await findImageButton(field);
  if (button) {
    try {
      const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 4000 }), clickElement(button)]);
      await chooser.accept([file]);
      sent = true;
    } catch {}
  }
  if (!sent) {
    const inputHandle = await field.evaluateHandle((node: any, dialogSel: string) => {
      const g: any = globalThis as any;
      const box = node.closest(dialogSel) ?? node.parentElement?.parentElement?.parentElement ?? g.document;
      const ok = (i: any) => !i.disabled && (!i.accept || /image|\.(jpe?g|png|gif|webp)/i.test(i.accept));
      return [...box.querySelectorAll('input[type="file"]')].find(ok) ?? [...g.document.querySelectorAll('input[type="file"]')].find(ok) ?? null;
    }, DIALOG_SEL);
    const input = inputHandle.asElement() as unknown as { uploadFile: (...paths: string[]) => Promise<void> } | null;
    if (!input) {
      await inputHandle.dispose();
      return button ? 'po kliknięciu ikonki zdjęcia nie otworzył się wybór pliku' : 'nie znalazłem ikonki zdjęcia w okienku';
    }
    await input.uploadFile(file);
    sent = true;
  }
  for (const end = Date.now() + waitMs; Date.now() < end; ) {
    if ((await previewCount(field)) > before) return null;
    await sleep(300);
  }
  return 'zdjęcie wybrane, ale w okienku nie pojawił się jego podgląd';
}

/** Czy pole tekstu nadal jest w dokumencie i widoczne (po udanej publikacji okienko się zamyka). */
async function fieldStillOpen(field: ElementHandle): Promise<boolean> {
  try {
    return await field.evaluate((el: any) => el.isConnected && el.offsetParent !== null);
  } catch {
    return false; // element odpięty od strony — okienko zamknięte
  }
}

/** Czy fragment tekstu calloutu jest widoczny na stronie poza otwartymi okienkami (np. w liście calloutów tokena). */
export async function textVisibleOnPage(page: Page, snippet: string): Promise<boolean> {
  return page.evaluate((s: string) => {
    // bez białych znaków i linków: textContent skleja akapity bez spacji, a pump.fun skraca/zamienia adresy URL
    // (stąd „okienko się zamknęło, ale nie widzę tekstu”, choć callout był na stronie)
    const norm = (t: string) => t.replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, '').toLowerCase();
    const doc: any = (globalThis as any).document;
    const clone = doc.body.cloneNode(true);
    clone.querySelectorAll('[role="dialog"], dialog, textarea, [contenteditable="true"]').forEach((n: any) => n.remove());
    const want = norm(s).slice(0, 30);
    return want.length > 0 && norm(clone.textContent || '').includes(want);
  }, snippet);
}

async function acceptCookiesIfPresent(page: Page): Promise<void> {
  const btn = await waitVisible(page, 'button', 3000);
  if (!btn) return;
  await clickButtonWithText(page, COOKIE_ACCEPT_LABELS);
}

// ---------------------------------------------------------------------------
//  Klasa pojedynczej przeglądarki
// ---------------------------------------------------------------------------
export interface PumpCalloutOptions {
  /** adres pump.fun (inny tylko w testach — atrapa strony na localhost) */
  baseUrl?: string;
  /** ZAWSZE bez okna (bez przełączania okno → tło); domyślnie tylko serwer bez ekranu */
  headless?: boolean;
  /** tylko testy: „okno do logowania” też bez okna, żeby sprawdzić przełączanie bez otwierania okien na ekranie */
  windowHeadless?: boolean;
  /** jak długo czekać po kliknięciu „Post” na zamknięcie okienka i pojawienie się calloutu */
  confirmMs?: number;
  /**
   * Wartość posiadanego tokena w USD dla portfela (null = nie da się ustalić). Bez tej funkcji bot nie sprawdza
   * wymogu pozycji (minimum $1) i niczego nie kupuje.
   */
  holdingsUsd?: (owner: string, mint: string) => Promise<number | null>;
  /** adres portfela tego konta (do sprawdzenia pozycji) */
  walletAddress?: string;
  /** jak długo czekać na pozycję po kliknięciu zakupu */
  buyWaitMs?: number;
  /** cykl życia przeglądarki w tle; domyślnie ALWAYS_ON (aplikacja używa ON_DEMAND) */
  lifecycle?: BrowserLifecycle;
  /** zdjęcie do posta (ścieżka pliku) albo null = bez zdjęcia; wołane raz na callout (losowanie z szansą — app.ts) */
  pickImage?: () => string | null;
}

/** Dane jednego calloutu na pump.fun. */
/**
 * Wczytanie strony pump.fun. Dawniej `networkidle2` z domyślnym limitem 30 s — przy obciążonym serwerze i ruchu
 * przez tunel (proxy przez komputer domowy) strona nie zdążała i logowanie/callout kończył się błędem
 * „Navigation timeout of 30000 ms exceeded”. Teraz: do 90 s na sam dokument, potem najwyżej 15 s na uspokojenie
 * sieci (pump.fun trzyma websockety, więc pełnej ciszy w sieci może nie być nigdy).
 */
export const PUMP_NAV_TIMEOUT_MS = 90_000;
async function gotoPump(page: Page, url: string): Promise<void> {
  // błędy połączenia przez tunel domowy (net::ERR_TIMED_OUT / CONNECTION_RESET / PROXY_CONNECTION_FAILED, gdy tunel
  // się na chwilę rozłączy) — do 2 ponowień z przerwą, zamiast od razu przerywać callout
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PUMP_NAV_TIMEOUT_MS });
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt >= 2 || !/net::ERR_(TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|PROXY_CONNECTION_FAILED|SOCKS_CONNECTION_FAILED|EMPTY_RESPONSE|TUNNEL_CONNECTION_FAILED)/.test(msg)) throw err;
      await sleep(attempt === 0 ? 3000 : 10_000);
    }
  }
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 15_000 }).catch(() => undefined);
}

/** Odczyt stanu logowania jednego konta dla panelu — dłużej czekamy tylko na stan z pamięci. */
export const STATUS_TIMEOUT_MS = 4_000;
/** Wynik obietnicy albo — po limicie czasu — wartość zastępcza (sama obietnica toczy się dalej w tle). */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => resolve(fallback()), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Opcje jednego calloutu: `auto` — auto-publikacja z serwera (bez okna do ręcznego dokończenia po błędzie). */
export interface CalloutRunOpts {
  auto?: boolean;
}

export interface PumpOpenArgs {
  text: string;
  tokenAddress: string | null;
  isSolana: boolean;
  /** token z sieci EVM (np. BNB) — pump.fun kupuje go za SOL (wymiana międzyłańcuchowa); pozycję sprawdzamy na stronie */
  evm?: boolean;
  /** kwota zakupu (USD), gdy portfel ma mniej niż $1 tego tokena */
  buyUsd?: number;
  /**
   * token z BNB: pozycję kupił już bot z portfela BNB konta — strona czeka, aż pump.fun ją zobaczy, i NIE kupuje
   * drugi raz za SOL (gdy jej nie zobaczy: `no_position`)
   */
  prefunded?: boolean;
  /** zdjęcie do dołączenia; undefined = losuje `pickImage` z opcji, null = bez zdjęcia */
  imagePath?: string | null;
}

/**
 * Przeglądarka jednego konta (portfela bota). „Zaloguj” otwiera WIDOCZNE okno, w którym człowiek loguje się ręcznie.
 * Gdy cykliczny poll z panelu zobaczy, że konto jest zalogowane, okno jest zamykane, a Chrome startuje na tym samym
 * profilu bez okna (tryb `background`) — callouty z tego konta idą już w tle. Konto zalogowane ręcznie jest
 * zapamiętane w profilu (LOGGED_IN_MARKER), więc po restarcie serwera startuje od razu w tle.
 */
export class PumpCalloutBrowser {
  private browser: Browser | null = null;
  private page: Page | null = null;
  private busy = false;
  private lastLogin: PumpLoginStatus | null = null;
  private mode: CalloutBrowserMode;
  /** okno otwarte do ręcznego dokończenia calloutu — poll nie przenosi konta w tło, dopóki użytkownik go nie zamknie */
  private manualHold = false;
  private loginWatch: ReturnType<typeof setInterval> | null = null;
  private queuedStart = false;
  private nextCheckAt = 0;
  private logoutSuspected = false;
  private readonly profileDir: string;
  private readonly baseUrl: string;
  private readonly forceHeadless: boolean;
  private readonly windowHeadless: boolean;
  private readonly confirmMs: number;
  private readonly holdingsUsd: PumpCalloutOptions['holdingsUsd'];
  private readonly walletAddress: string | null;
  private readonly buyWaitMs: number;
  private readonly lifecycle: BrowserLifecycle;
  private readonly pickImage: PumpCalloutOptions['pickImage'];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** trwa samo sprawdzenie w tle (bez akcji użytkownika) — po nim Chrome zamyka się od razu, nie po idleCloseMs */
  private checkOnly = false;
  /** ekran osoby, która ostatnio kliknęła „Zaloguj”/callout dla tego konta (np. „:2”); null = domyślny ekran procesu */
  private windowDisplay: string | null = null;
  /** trwające zamykanie Chrome — nowy start na tym profilu czeka na nie (inaczej SingletonLock) */
  private closing: Promise<void> | null = null;

  constructor(profileDir: string, opts: PumpCalloutOptions = {}) {
    this.profileDir = profileDir;
    this.baseUrl = (opts.baseUrl ?? 'https://pump.fun').replace(/\/+$/, '');
    this.forceHeadless = opts.headless ?? DEFAULT_HEADLESS;
    this.windowHeadless = opts.windowHeadless ?? false;
    // pump.fun idzie przez proxy na komputerze domowym (Cloudflare blokuje serwer) — wysłanie postu bywa wolne; 12 s
    // nie wystarczało (sesja 53: „Call $MHB” kliknięte, okienko jeszcze otwarte), więc czekamy do 30 s
    this.confirmMs = opts.confirmMs ?? 30_000;
    this.holdingsUsd = opts.holdingsUsd;
    this.walletAddress = opts.walletAddress ?? null;
    this.buyWaitMs = opts.buyWaitMs ?? 45_000;
    this.lifecycle = opts.lifecycle ?? ALWAYS_ON;
    this.pickImage = opts.pickImage;
    this.mode = this.forceHeadless ? 'forced' : hasLoginMarker(profileDir) ? 'background' : 'window';
    // na żądanie: po restarcie serwera konto zalogowane wcześniej od razu „zalogowane” (z profilu), bez startu Chrome;
    // prawdziwe sprawdzenie w terminie liczonym od ostatniego potwierdzenia
    const marker = this.lifecycle.trustMarker && this.mode === 'background' ? readLoginMarker(profileDir) : null;
    if (marker) {
      this.lastLogin = { ...this.status('logged_in', marker.account), message: IDLE_MESSAGE };
      this.nextCheckAt = firstCheckAt(this.lifecycle, marker.at);
    }
  }

  private get onDemand(): boolean {
    return this.lifecycle.idleCloseMs > 0;
  }

  /** Po pracy w tle: zamknięcie Chrome po chwili bezczynności (ON_DEMAND). Każda nowa akcja odwołuje zamknięcie. */
  private scheduleIdleClose(): void {
    this.clearIdleClose();
    if (!this.onDemand) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.busy || this.queuedStart || this.mode !== 'background' || this.manualHold || !this.browser) return;
      if (this.lastLogin?.state === 'logged_in') this.lastLogin = { ...this.lastLogin, message: IDLE_MESSAGE };
      void this.close();
    }, this.checkOnly ? Math.min(BACKGROUND_CHECK_CLOSE_MS, this.lifecycle.idleCloseMs) : this.lifecycle.idleCloseMs);
    this.idleTimer.unref?.();
  }

  private clearIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** Bieżący tryb przeglądarki (okno do logowania / w tle / zawsze bez okna). */
  get browserMode(): CalloutBrowserMode {
    return this.mode;
  }

  private status(state: PumpLoginState, account: string | null = null): PumpLoginStatus {
    return { state, account, message: loginMessages(this.mode)[state], background: this.mode === 'background' };
  }

  /** Stan bez czekania (ostatni znany albo z markera logowania) — gdy prawdziwe sprawdzenie trwa za długo. */
  quickStatus(): PumpLoginStatus {
    return this.busyStatus();
  }

  private busyStatus(): PumpLoginStatus {
    if (this.lastLogin) return this.lastLogin;
    // pierwsze uruchomienie po restarcie serwera — konto zalogowane wcześniej startuje w tle
    if (hasLoginMarker(this.profileDir)) return { ...this.status('logged_in'), message: 'Uruchamiam w tle konto zalogowane na pump.fun…' };
    return { state: 'unknown', account: null, message: 'Okno pump.fun jest właśnie zajęte — poczekaj chwilę.' };
  }

  /** Zapamiętuje w profilu, czy konto jest zalogowane (decyduje o starcie w tle po restarcie serwera). */
  private noteLogin(s: PumpLoginStatus): void {
    if (s.state === 'logged_in') writeLoginMarker(this.profileDir, true, s.account);
    else if (s.state === 'logged_out' || s.state === 'terms') writeLoginMarker(this.profileDir, false);
  }

  /** Zob. `confirmLogout` — pierwsze „wylogowanie” z kontroli w tle tylko zapowiada ponowne sprawdzenie. */
  private holdFirstLogout(s: PumpLoginStatus, interactive: boolean): PumpLoginStatus | null {
    const d = confirmLogout(this.logoutSuspected, s.state, !interactive && this.mode === 'background' && hasLoginMarker(this.profileDir));
    this.logoutSuspected = d.suspected;
    if (!d.hold) return null;
    this.nextCheckAt = Date.now() + LOGOUT_CONFIRM_DELAY_MS;
    return this.lastLogin?.state === 'logged_in' ? this.lastLogin : (this.lastLogin = this.status('unknown'));
  }

  private async alive(): Promise<boolean> {
    if (!this.browser || !this.page) return false;
    if (browserAlive(this.browser, this.page)) return true;
    await this.close();
    return false;
  }

  /**
   * `want` — wymuszony tryb (okno do logowania albo tło); działająca przeglądarka w innym trybie jest zamykana
   * i uruchamiana od nowa na tym samym profilu. Bez `want`: działająca zostaje, a nowa startuje w tle, jeśli konto
   * było już zalogowane ręcznie (znacznik w profilu), inaczej z oknem.
   */
  private async ensureBrowser(want?: 'window' | 'background'): Promise<{ browser: Browser; page: Page }> {
    this.clearIdleClose();
    if (this.closing) await this.closing; // Chrome tego profilu jeszcze się zamyka (np. po bezczynności)
    const target: CalloutBrowserMode = this.forceHeadless ? 'forced' : (want ?? (hasLoginMarker(this.profileDir) ? 'background' : 'window'));
    // czy TEN proces już zarządzał jakąś przeglądarką tego konta (np. oknem logowania, które za chwilę zamkniemy
    // przy przejściu w tło) — jeśli tak, reconnect niżej jest wyłączony: inaczej mógłby się podłączyć do przeglądarki,
    // którą sami właśnie zamykamy (wyścig z `close()` poniżej), zamiast uruchomić naprawdę nową, czystą w tle
    const hadOwnBrowser = !!this.browser;
    if (await this.alive()) {
      if (!want || this.mode === target) return { browser: this.browser!, page: this.page! };
      await this.close();
    }
    fs.mkdirSync(this.profileDir, { recursive: true });
    this.mode = target;

    // zanim uruchomimy nowego Chrome: tryb „w tle” mógł już działać jako osierocony proces sprzed awarii/restartu
    // serwera bez czystego zamknięcia (ten proces nic o nim nie wiedział — `hadOwnBrowser` fałsz) — wtedy podłączamy
    // się do niego zamiast ryzykować SingletonLock. Dla okna logowania i dla przejścia window→background WEWNĄTRZ
    // tej samej sesji procesu reconnect pomijamy: chcemy naprawdę nowej, czystej przeglądarki, nie tej co właśnie gasimy.
    let browser: Browser | null = target === 'background' && !hadOwnBrowser ? await reconnectRunningChrome(this.profileDir) : null;
    try {
      if (!browser) {
        // launch przez `any`, bo typy puppeteer-extra nie zawierają launch
        browser = await puppeteerAny.launch({
          headless: target !== 'window' || this.windowHeadless, // okno tylko do ręcznego logowania; po zalogowaniu — w tle
          userDataDir: this.profileDir,        // osobny profil Chrome dla każdego portfela bota
          ...(SYSTEM_CHROME ? { executablePath: SYSTEM_CHROME } : {}),
          // bez --ignore-certificate-errors: przy błędnym certyfikacie (np. podstawiona strona) Chrome odmówi połączenia
          args: [
            ...(NO_SANDBOX ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
            '--disable-dev-shm-usage',
            '--disable-blink-features=AutomationControlled',
            '--disable-infobars',
            '--disable-extensions',
            '--disable-gpu',
            '--window-size=1280,900',
            '--no-first-run',
            '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            ...LEAN_CHROME_ARGS,
            ...pumpProxyArgs(),
            ...(target === 'window' && !this.windowHeadless ? loginWindowArgs(900) : []),
          ],
          ignoreDefaultArgs: ['--enable-automation'],
          defaultViewport: null,
          ...(target === 'window' && !this.windowHeadless && this.windowDisplay ? { env: { ...process.env, DISPLAY: this.windowDisplay } } : {}),
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/istniejącej sesji|existing browser session|already in use|SingletonLock/i.test(msg)) {
        throw new UserError('Okno Chrome z pump.fun z poprzedniego uruchomienia jest nadal otwarte — zamknij je i spróbuj ponownie.');
      }
      throw err;
    }
    if (!browser) throw new Error('Nie udało się ani podłączyć, ani uruchomić przeglądarki pump.fun');

    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    // użytkownik może sam zamknąć widoczne okno — wtedy zapominamy przeglądarkę; konto zalogowane ręcznie wraca
    // przy następnym pollu w tle (np. po zamknięciu okna, w którym dokańczał callout)
    browser.on('disconnected', () => {
      if (this.browser === browser) {
        this.browser = null;
        this.page = null;
        this.manualHold = false;
        if (!this.forceHeadless && hasLoginMarker(this.profileDir)) this.mode = 'background';
      }
    });
    this.browser = browser;
    this.page = page;
    return { browser, page };
  }

  /**
   * Po skończonej akcji konto w tle czeka na pustej stronie: żywa strona pump.fun (feed, ranking, ceny) w kilkudziesięciu
   * kontach naraz zamulała komputer. Sesja zostaje w profilu; sprawdzenie i publikacja same wracają na pump.fun.
   * (Nie zamrażanie strony: Chrome zostawia ją potem trwale „hidden” i publikacja trwa minuty.)
   */
  private async parkIdle(): Promise<void> {
    if (this.mode !== 'background' || this.manualHold || !this.page) return;
    await this.page.goto('about:blank').catch(() => undefined);
    this.scheduleIdleClose();
  }

  private onPump(url: string): boolean {
    return url === this.baseUrl || url.startsWith(this.baseUrl + '/');
  }

  /**
   * `interactive=true` (przycisk „Zaloguj”, jawna akcja użytkownika): klika „Agree”/„Sign in”, żeby
   * ruszyć proces logowania. `interactive=false` (cykliczne odpytywanie w tle co kilka sekund): TYLKO
   * czyta stan, nigdy nie klika — klikanie „Sign in” przy każdym pollu otwierałoby za każdym razem nowe
   * okienko logowania Google, zamykając to, w którym użytkownik akurat się loguje.
   */
  private async readLogin(page: Page, interactive: boolean, waitMs = interactive ? 12_000 : 10_000): Promise<PumpLoginStatus> {
    const status = (state: PumpLoginState, account: string | null = null) => this.status(state, account);
    const end = Date.now() + waitMs;
    let signInSince: number | null = null;
    while (Date.now() < end) {
      const title = await page.title().catch(() => '');
      if (/just a moment|cierpliwo|attention required/i.test(title) || (await page.$('#challenge-form, #challenge-running, iframe[src*="challenges.cloudflare.com"]'))) {
        return status('verification');
      }
      // zalogowany: link do własnego profilu („@nazwa”; linki z rankingu i feedu to obce konta) albo „Deposit”, który
      // pump.fun pokazuje tylko zalogowanym. Ma pierwszeństwo przed „Sign in” — wąski układ (okno 800 px) pokazuje go
      // także zalogowanym, w polu „Add your callout”.
      const profile = await page.$('a[href^="/profile/"][aria-label^="@"]');
      if (profile) {
        const href = await profile.evaluate((el) => el.getAttribute('href') || '');
        const id = decodeURIComponent(href.split('/profile/')[1]?.split(/[?#/]/)[0] ?? '');
        const label = await profile.evaluate((el) => el.textContent?.trim() || '');
        return status('logged_in', label || id || null);
      }
      if (await hasButtonWithText(page, LOGGED_IN_LABELS)) return status('logged_in', this.lastLogin?.account ?? null);
      if (interactive) {
        await acceptCookiesIfPresent(page);
        if (await clickButtonWithText(page, TERMS_LABELS)) return status('terms');
        if (await clickButtonWithText(page, SIGN_IN_LABELS)) return status('logged_out');
      } else {
        if (await hasButtonWithText(page, TERMS_LABELS)) return status('terms');
        // tuż po wczytaniu pump.fun pokazuje „Sign in”, zanim przywróci sesję — wylogowanie dopiero, gdy przycisk się utrzymuje
        if (await hasButtonWithText(page, SIGN_IN_LABELS)) {
          signInSince ??= Date.now();
          if (Date.now() - signInSince >= 5000) return status('logged_out');
        } else {
          signInSince = null;
        }
      }
      await sleep(300);
    }
    return status('unknown');
  }

  /** Odczyt stanu logowania na stronie (bez zmiany trybu przeglądarki). */
  private async readAt(page: Page, interactive: boolean): Promise<PumpLoginStatus> {
    const url = page.url();
    if (!this.onPump(url)) {
      // cykliczne odpytywanie NIE przenosi okna z powrotem na pump.fun: użytkownik może być w trakcie logowania
      // na stronie Google — przerwanie przekierowania zepsułoby mu logowanie
      if (!interactive && url !== 'about:blank') {
        return { state: 'unknown', account: null, message: 'Okno jest teraz poza pump.fun (np. logowanie przez Google) — dokończ je w oknie Chrome.' };
      }
      await gotoPump(page, this.baseUrl + '/');
      await acceptCookiesIfPresent(page);
      // strona wczytana od zera (konto w tle czeka na about:blank) — przy wielu kontach naraz nagłówek z kontem
      // potrafi się pojawić dopiero po kilkunastu sekundach
      return this.readLogin(page, interactive, 25_000);
    }
    return this.readLogin(page, interactive);
  }

  /** Konto zalogowane ręcznie w oknie → zamykamy okno i uruchamiamy Chrome bez okna na tym samym profilu. */
  private async toBackground(): Promise<PumpLoginStatus> {
    writeLoginMarker(this.profileDir, true);
    const { page } = await this.ensureBrowser('background');
    return this.readAt(page, false);
  }

  private async runCheck(interactive: boolean): Promise<PumpLoginStatus> {
    if (this.busy) return this.busyStatus();
    this.busy = true;
    try {
      let { page } = await this.ensureBrowser();
      // w tle niczego nie klikamy: okna nie widać, a logowanie i tak musi zrobić człowiek
      let s = await this.readAt(page, interactive && this.mode !== 'background');
      if (interactive && this.mode === 'background' && s.state !== 'logged_in') {
        // „Zaloguj” przy koncie, które w tle nie jest zalogowane → widoczne okno do ręcznego logowania
        ({ page } = await this.ensureBrowser('window'));
        s = await this.readAt(page, true);
      }
      // automatyczne sprawdzenie w tle nie zdążyło ustalić stanu w limicie czasu (obciążony serwer, strona nie
      // doładowała) — to NIE jest sygnał wylogowania (tym jest dopiero widoczny i utrzymujący się „Sign in”, patrz
      // readLogin); przy zaufanym znaczniku zostajemy przy ostatnim dobrym stanie, żeby przeciążenie nie zrzucało
      // zalogowanych kont do „czeka na logowanie” (i nie wypadały przez to z rotacji auto-calloutu)
      if (!interactive && s.state === 'unknown' && this.lastLogin?.state === 'logged_in' && this.lifecycle.trustMarker && hasLoginMarker(this.profileDir)) {
        this.nextCheckAt = Date.now() + nextCheckDelay(this.lifecycle, 'unknown');
        return this.lastLogin;
      }
      const held = this.holdFirstLogout(s, interactive);
      if (held) return held;
      this.noteLogin(s);
      // okno otwarte do dokończenia calloutu ręcznie zostaje, dopóki użytkownik go nie zamknie
      if (s.state === 'logged_in' && this.mode === 'window' && !this.manualHold) s = await this.toBackground();
      if (s.state !== 'logged_in' && this.mode === 'window' && !this.manualHold) this.watchLogin();
      // losowe przesunięcie: konta startujące razem nie sprawdzają się potem wszystkie w tej samej chwili
      this.nextCheckAt = Date.now() + nextCheckDelay(this.lifecycle, s.state);
      return (this.lastLogin = s);
    } finally {
      // jeszcze pod `busy` — inaczej mogłoby trafić w stronę, której właśnie zaczęła używać kolejna akcja
      await this.parkIdle();
      this.busy = false;
    }
  }

  /**
   * Okno logowania otwarte → serwer sam sprawdza co 3 s, czy użytkownik się już zalogował, i przenosi konto w tło.
   * Bez tego przejście zależało od pollu z zakładki Callout (inna zakładka / portfel spoza listy = okno zostawało).
   */
  private watchLogin(): void {
    if (this.loginWatch || this.forceHeadless) return;
    this.loginWatch = setInterval(() => {
      if (!this.browser || this.mode !== 'window' || this.manualHold) return this.stopLoginWatch();
      if (!this.busy) void this.runCheck(false).catch(() => undefined);
    }, 3000);
    this.loginWatch.unref?.();
  }

  private stopLoginWatch(): void {
    if (this.loginWatch) clearInterval(this.loginWatch);
    this.loginWatch = null;
  }

  /** Start konta w tle przez wspólną kolejkę (withStartSlot); kolejne pollingi w tym czasie tylko czytają stan. */
  private async startInBackground(): Promise<PumpLoginStatus> {
    if (this.queuedStart) return this.busyStatus();
    this.queuedStart = true;
    try {
      return await withStartSlot(async () => {
        this.checkOnly = true;
        try {
          return await this.runCheck(false);
        } finally {
          this.checkOnly = false;
        }
      });
    } finally {
      this.queuedStart = false;
    }
  }

  /** Jawna akcja użytkownika (przycisk „Zaloguj”) — otwiera okno do ręcznego logowania i klika Terms/Sign in. */
  /**
   * Akcja użytkownika (Zaloguj, Opublikuj) czeka, aż skończy się trwające sprawdzenie z panelu (np. start przeglądarki
   * w tle trwa kilka sekund), zamiast od razu odpowiadać „zajęte”. Zwraca false, gdy po `ms` dalej jest zajęte.
   */
  private async waitIdle(ms = 60_000): Promise<boolean> {
    for (const end = Date.now() + ms; this.busy && Date.now() < end; ) await sleep(250);
    return !this.busy;
  }

  /** Na którym ekranie otwierać okno tego konta (ekran osoby, która kliknęła w panelu). Otwarte już okno zostaje, gdzie jest. */
  setWindowDisplay(display: string | null): void {
    this.windowDisplay = display;
  }

  async checkLogin(): Promise<PumpLoginStatus> {
    if (!(await this.waitIdle())) return this.lastLogin ?? { state: 'unknown', account: null, message: 'Okno pump.fun jest zajęte dłużej niż minutę — spróbuj ponownie.' };
    return this.runCheck(true);
  }

  async loginStatusIfOpen(): Promise<PumpLoginStatus> {
    // Uwaga: nie wolno tu wołać alive() — jego page.title() nie jest chronione flagą `busy`,
    // wiec dwa odpytania nachodzace na siebie w czasie (np. odswiezenie listy botow i cykliczny
    // poll) moga trafic w sam srodek nawigacji w runCheck()/open() i zamkniec okno w polowie akcji.
    // runCheck() samo ustawia `busy` synchronicznie przed pierwszym await, wiec jest bezpieczne.
    if (this.busy) return this.busyStatus();
    if (this.onDemand && this.mode === 'background') {
      // na żądanie: stan z ostatniego sprawdzenia aż do terminu kolejnego — Chrome mógł już zostać zamknięty
      if (this.lastLogin && Date.now() < this.nextCheckAt) return this.lastLogin;
      // wylogowane konto czeka na „Zaloguj” (człowiek) — samo z siebie nie uruchamia Chrome
      if (!this.browser && !hasLoginMarker(this.profileDir) && this.lastLogin && this.lastLogin.state !== 'closed') return this.lastLogin;
    }
    if (!this.browser) {
      // konto zalogowane wcześniej ręcznie (np. przed restartem serwera) — uruchamiamy je w tle, w kolejce startów
      if (this.mode === 'background' && hasLoginMarker(this.profileDir)) return this.startInBackground();
      return (this.lastLogin = this.status('closed'));
    }
    // konto zalogowane w tle sprawdzamy naprawdę najwyżej co minutę — inaczej poll z panelu (co 4 s) ciągle budziłby
    // zamrożoną stronę; w międzyczasie ostatni stan
    if (this.mode === 'background' && this.lastLogin?.state === 'logged_in' && Date.now() < this.nextCheckAt) return this.lastLogin;
    // sprawdzenie w tle wczytuje stronę — przez wspólną kolejkę, jak start (najwyżej kilka kont naraz)
    if (this.mode === 'background') return this.startInBackground();
    // interactive=false: cykliczny poll z panelu tylko czyta stan, nigdy nie klika Sign in.
    return this.runCheck(false);
  }

  async open(args: PumpOpenArgs, opts: CalloutRunOpts = {}): Promise<CalloutOpenResult> {
    if (!(await this.waitIdle())) return { status: 'partial', message: 'Okno pump.fun jest zajęte dłużej niż minutę — spróbuj ponownie.' };
    const url = (args.isSolana || args.evm) && args.tokenAddress ? `${this.baseUrl}/coin/${args.tokenAddress}` : `${this.baseUrl}/`;
    // zdjęcie losowane raz na callout (nie przy każdej próbie) — błąd losowania nie blokuje posta
    let imagePath = args.imagePath;
    if (imagePath === undefined) {
      try {
        imagePath = this.pickImage?.() ?? null;
      } catch {
        imagePath = null;
      }
    }
    const result = await this.openOnce({ ...args, imagePath }, url);
    // auto-publikacja (serwer, bez człowieka przy ekranie): nieudany callout NIE otwiera okna do ręcznego dokończenia —
    // takie okno zostawało na ekranie serwera, trzymało konto poza tłem i blokowało restart „gdy bezczynny”
    if (opts.auto) return result;
    // tryb sprawdzamy PO calloucie: przeglądarka mogła dopiero wystartować (w tle, jeśli konto było zalogowane)
    return this.finishManually(result, this.mode === 'background', url);
  }

  /**
   * Callout, który nie doszedł do końca (`partial`), trzeba dokończyć ręcznie — a w tle nie ma okna. Wtedy konto
   * dostaje widoczne okno na tej samej stronie i zostaje w nim (poll nie przenosi go w tło), dopóki użytkownik
   * go nie zamknie. Po udanym calloucie konto wraca w tło przy najbliższym pollu.
   */
  private async finishManually(r: CalloutOpenResult, fromBackground: boolean, url: string): Promise<CalloutOpenResult> {
    if (r.status === 'ready' || r.status === 'unconfirmed') {
      this.manualHold = false;
      return r;
    }
    if (r.status !== 'partial' || this.forceHeadless) return r;
    this.manualHold = true;
    if (!fromBackground || this.busy) return r;
    this.busy = true;
    try {
      const { page } = await this.ensureBrowser('window');
      await page.goto(url, { waitUntil: 'networkidle2' }).catch(() => undefined);
      await acceptCookiesIfPresent(page).catch(() => undefined);
    } catch (err) {
      return { status: 'partial', message: `Callout w tle nie doszedł do końca, a okna Chrome nie udało się otworzyć: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      this.busy = false;
    }
    return { status: 'partial', message: `Callout w tle nie doszedł do końca: ${leadSentence(r.message)} Otworzyłem okno Chrome tego konta na tej stronie — dokończ callout ręcznie (tekst jest w schowku). Po zamknięciu okna konto wróci w tło.` };
  }

  private async openOnce(args: PumpOpenArgs, url: string): Promise<CalloutOpenResult> {
    this.busy = true;
    try {
      const { page } = await this.ensureBrowser();
      await gotoPump(page, url);
      await acceptCookiesIfPresent(page);

      // w tle nie klikamy „Sign in” (okna nie widać) — konto trzeba zalogować ręcznie przyciskiem „Zaloguj”
      const login = await this.readLogin(page, this.mode !== 'background', PUBLISH_LOGIN_WAIT_MS);
      this.lastLogin = login;
      this.noteLogin(login);
      // „nie da się ustalić” przy koncie zalogowanym wcześniej (strona przy zimnym starcie renderuje się wolno) nie
      // przerywa calloutu — jeśli konto jednak nie jest zalogowane, kroki publikacji to wykażą (i zapiszą zrzut)
      const proceed = login.state === 'logged_in' || (login.state === 'unknown' && hasLoginMarker(this.profileDir));
      const debug = async (r: CalloutOpenResult, step: string): Promise<CalloutOpenResult> => {
        if (r.status === 'ready' || r.status === 'unconfirmed') return r;
        const file = await saveCalloutDebug(page, this.profileDir, 'pumpfun', step, r.message);
        return file ? { ...r, message: `${r.message} [zrzut: ${file}]` } : r;
      };
      if (!proceed) return await debug({ status: 'login_required', message: login.message }, 'login');

      try {
        return await debug(await this.calloutSteps(page, args), 'callout');
      } catch (err) {
        // błąd strony w trakcie klikania (np. przycisk zasłonięty, strona się przeładowała) — bez surowego błędu w panelu:
        // `partial`, a konto dostaje okno na stronie tokena do dokończenia ręcznie
        const msg = err instanceof Error ? err.message : String(err);
        return await debug({ status: 'partial', message: `Nie udało się dokończyć calloutu na pump.fun (${msg}). Dokończ go ręcznie w oknie Chrome — tekst jest w schowku.` }, 'error');
      }
    } finally {
      await this.parkIdle();
      this.busy = false;
    }
  }

  /** Wartość tokena w portfelu (USD) albo null, gdy nie da się jej sprawdzić (brak funkcji, adresu, ceny, błąd RPC). */
  private async heldUsd(mint: string): Promise<number | null> {
    if (!this.holdingsUsd || !this.walletAddress) return null;
    return this.holdingsUsd(this.walletAddress, mint).catch(() => null);
  }

  /**
   * Wymóg pump.fun: callout może opublikować tylko portfel, który ma co najmniej $1 tego tokena. Gdy ma mniej, bot
   * kupuje za `buyUsd` w panelu handlu na stronie tokena — JEDEN raz — i czeka, aż pozycja pojawi się na blockchainie.
   * Zwraca wynik do przerwania calloutu albo null (można publikować) i informację, czy był zakup.
   */
  private async ensurePosition(page: Page, args: PumpOpenArgs): Promise<{ stop: CalloutOpenResult | null; bought: boolean }> {
    if (args.evm && args.tokenAddress) return this.ensureEvmPosition(page, args);
    if (!args.isSolana || !args.tokenAddress) return { stop: null, bought: false };
    const mint = args.tokenAddress;
    const before = await this.heldUsd(mint);
    // nie da się sprawdzić (np. brak ceny) — nie zgadujemy i niczego nie kupujemy; pump.fun sam odrzuci callout, jeśli trzeba
    if (before === null || before >= PUMP_MIN_POSITION_USD) return { stop: null, bought: false };

    const buyUsd = args.buyUsd ?? 0;
    if (buyUsd < PUMP_MIN_POSITION_USD) {
      return { stop: { status: 'no_funds', message: `Portfel ma ${usd(before)} tego tokena, a pump.fun wymaga co najmniej ${usd(PUMP_MIN_POSITION_USD)}, żeby opublikować callout.` }, bought: false };
    }
    const input = await findUsdAmountInput(page);
    if (!input) {
      return { stop: { status: 'partial', message: `Portfel ma ${usd(before)} tego tokena (wymagane ${usd(PUMP_MIN_POSITION_USD)}), a nie znalazłem panelu kupna z polem kwoty w USD. Kup ręcznie i opublikuj callout.` }, bought: false };
    }
    const { tab } = await findTradeButtons(input);
    if (tab) {
      await clickElement(tab);
      await sleep(400);
    }
    await focusField(input);
    await input.evaluate((el: any) => el.select?.());
    await page.keyboard.press('Backspace');
    await input.type(String(buyUsd));
    await sleep(600);
    const { submit } = await findTradeButtons(input);
    if (!submit) {
      return { stop: { status: 'partial', message: `Wpisałem ${usd(buyUsd)}, ale nie znalazłem przycisku zakupu. Kup ręcznie i opublikuj callout.` }, bought: false };
    }
    if (await submit.evaluate((b: any) => !!b.disabled || b.getAttribute('aria-disabled') === 'true' || /insufficient|niewystarczaj|za mało/i.test(b.textContent ?? ''))) {
      return { stop: { status: 'no_funds', message: `Wpisałem ${usd(buyUsd)}, ale przycisk zakupu jest nieaktywny — na portfelu jest pewnie za mało SOL. Doładuj portfel i spróbuj ponownie.` }, bought: false };
    }
    await clickElement(submit); // jedno kliknięcie (zapasowy sposób tylko, gdy pierwszy w ogóle się nie wykonał)

    // czekamy na pozycję na blockchainie; okienko potwierdzenia (jeśli strona je pokaże) klikamy raz
    let confirmed = false;
    let held: number | null = before;
    for (const end = Date.now() + this.buyWaitMs; Date.now() < end; ) {
      if (!confirmed && (await confirmTradeDialogIfAny(page).catch(() => false))) confirmed = true;
      held = await this.heldUsd(mint);
      if (held !== null && held >= PUMP_MIN_POSITION_USD) return { stop: null, bought: true };
      await sleep(1500);
    }
    if (held !== null && held > before) {
      return { stop: { status: 'partial', message: `Kupiłem za ${usd(buyUsd)}, ale pozycja jest warta ${usd(held)} — mniej niż wymagane ${usd(PUMP_MIN_POSITION_USD)} (opłaty, poślizg). Dokup ręcznie i opublikuj callout.` }, bought: true };
    }
    return { stop: { status: 'partial', message: `Kliknąłem zakup za ${usd(buyUsd)}, ale pozycja się nie pojawiła. Nie kupuję drugi raz — sprawdź, czy zakup przeszedł, i opublikuj callout ręcznie.` }, bought: true };
  }

  /**
   * Token z BNB (EVM): saldo tokena nie jest na portfelu Solany konta, więc pozycję czytamy ze strony — pump.fun
   * pokazuje „Kup $X+, aby dodać swój Callout”, dopóki konto jej nie ma. Wtedy JEDEN zakup za `buyUsd` (pump.fun płaci
   * SOL-em, wymiana międzyłańcuchowa) i czekanie, aż ten napis zniknie.
   */
  private async ensureEvmPosition(page: Page, args: PumpOpenArgs): Promise<{ stop: CalloutOpenResult | null; bought: boolean }> {
    const NEEDS = /(?:buy|kup)\s*\$\s?([\d.,]+)\+?[^\n]{0,40}callout/i;
    const needed = async () => NEEDS.exec(await page.evaluate(() => (globalThis as any).document?.body?.innerText ?? '').catch(() => ''));
    const need = await needed();
    if (!need) return { stop: null, bought: false };
    const min = Number(need[1]!.replace(',', '.')) || PUMP_MIN_POSITION_USD;
    // pump.fun po zakupie międzyłańcuchowym długo zostawia napis „Buy $X+ to add your callout”, choć panel pozycji
    // pokazuje już „Position $Y Holding” ≥ X (10.12: $1,54 przy progu $1,25) — liczy się pozycja, nie napis
    const heldUsd = async () => {
      const text = String(await page.evaluate(() => (globalThis as any).document?.body?.innerText ?? '').catch(() => ''));
      const m = /Position[\s\S]{0,30}?\$\s?([\d.,]+)\s*Holding/i.exec(text);
      return m ? Number(m[1]!.replace(/,/g, '')) || 0 : 0;
    };
    if ((await heldUsd()) >= min) return { stop: null, bought: false };
    // pozycję kupił bot z portfela BNB konta (PancakeSwap) — pump.fun pokazuje ją z opóźnieniem; czekamy z przeładowaniem
    // strony (dwa poprawne odczyty pełnej strony z rzędu) zamiast kupować drugi raz za SOL
    if (args.prefunded) {
      let okReads = 0;
      let reloadedAt = Date.now();
      for (const end = Date.now() + PUMP_PREFUNDED_WAIT_MS; Date.now() < end; ) {
        await sleep(2000);
        const text = String(await page.evaluate(() => (globalThis as any).document?.body?.innerText ?? '').catch(() => ''));
        const ok = text.length > 800 && (!NEEDS.test(text) || (await heldUsd()) >= min);
        okReads = ok ? okReads + 1 : 0;
        if (okReads >= 2) return { stop: null, bought: false };
        if (Date.now() - reloadedAt > 15_000) {
          reloadedAt = Date.now();
          await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
          await sleep(3000);
        }
      }
      const held = await heldUsd();
      return {
        stop: {
          status: 'no_position',
          message: `Bot kupił pozycję z portfela BNB konta, ale pump.fun dalej wymaga pozycji za ${usd(min)}+${held > 0 ? ` (widzi ${usd(held)})` : ''} — czekałem ${Math.round(PUMP_PREFUNDED_WAIT_MS / 1000)} s. Nie dokupuję za SOL.`,
        },
        bought: false,
      };
    }
    // zapas ponad próg: po opłatach i poślizgu wymiany międzyłańcuchowej pozycja wychodzi mniejsza (10.12: kupione
    // za $1,25 → pozycja $1,13 przy progu $1,25, callout zablokowany)
    const buyUsd = Math.round(Math.max(args.buyUsd ?? 0, min * 1.35) * 100) / 100;
    const input = await findUsdAmountInput(page);
    if (!input) return { stop: { status: 'partial', message: `pump.fun wymaga pozycji za ${usd(min)}+, a nie znalazłem panelu kupna z polem kwoty w USD. Kup ręcznie i opublikuj callout.` }, bought: false };
    const { tab } = await findTradeButtons(input);
    if (tab) {
      await clickElement(tab);
      await sleep(400);
    }
    // kwota: kliknięcie w pole, zaznaczenie wszystkiego i wpisanie; sprawdzamy, czy pole naprawdę ją ma — na stronie
    // tokena z BNB samo input.type potrafiło zostawić „$ 0” („Enter an amount”), a bot klikał nieaktywny zakup
    const amountOk = async () => /[1-9]/.test(String(await input.evaluate((el: any) => el.value ?? '').catch(() => '')));
    for (let attempt = 0; attempt < 2 && !(await amountOk()); attempt++) {
      await clickElement(input).catch(() => undefined);
      await focusField(input);
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyA');
      await page.keyboard.up('Control');
      await page.keyboard.press('Backspace');
      await page.keyboard.type(String(buyUsd), { delay: 60 });
      await sleep(900);
    }
    if (!(await amountOk())) return { stop: { status: 'partial', message: `Nie udało się wpisać kwoty ${usd(buyUsd)} w panelu kupna pump.fun (pole zostaje puste). Kup ręcznie i opublikuj callout.` }, bought: false };
    const { submit } = await findTradeButtons(input);
    if (!submit) return { stop: { status: 'partial', message: `Wpisałem ${usd(buyUsd)}, ale nie znalazłem przycisku zakupu. Kup ręcznie i opublikuj callout.` }, bought: false };
    const label = String(await submit.evaluate((b: any) => b.textContent ?? '').catch(() => ''));
    if (/insufficient|niewystarczaj|za mało/i.test(label)) {
      return { stop: { status: 'no_funds', message: `Wpisałem ${usd(buyUsd)}, ale pump.fun pisze „${label.trim()}” — na portfelu konta jest za mało środków (płaci SOL-em). Doładuj portfel i spróbuj ponownie.` }, bought: false };
    }
    if (/enter an amount|wpisz kwot/i.test(label) || (await submit.evaluate((b: any) => !!b.disabled || b.getAttribute('aria-disabled') === 'true'))) {
      return { stop: { status: 'partial', message: `Wpisałem ${usd(buyUsd)}, ale przycisk zakupu jest nieaktywny („${label.trim()}”). Kup ręcznie i opublikuj callout.` }, bought: false };
    }
    await clickElement(submit);
    let confirmed = false;
    // sukces: strona DWA RAZY z rzędu (pełna treść, nie w trakcie przeładowania) nie wymaga już pozycji
    let okReads = 0;
    let reloadedAt = Date.now();
    for (const end = Date.now() + 75_000; Date.now() < end; ) {
      if (!confirmed && (await confirmTradeDialogIfAny(page).catch(() => false))) confirmed = true;
      await sleep(2000);
      const text = String(await page.evaluate(() => (globalThis as any).document?.body?.innerText ?? '').catch(() => ''));
      const ok = text.length > 800 && ((!NEEDS.test(text) && !/insufficient|don.t hold|nie posiadasz/i.test(text)) || (await heldUsd()) >= min);
      okReads = ok ? okReads + 1 : 0;
      if (okReads >= 2) return { stop: null, bought: true };
      // napis o wymaganej pozycji potrafi wisieć do przeładowania strony
      if (Date.now() - reloadedAt > 20_000) {
        reloadedAt = Date.now();
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
        await sleep(3000);
      }
    }
    return { stop: { status: 'partial', message: `Kliknąłem zakup za ${usd(buyUsd)} (pump.fun płaci SOL-em), ale strona dalej wymaga pozycji do calloutu. Nie kupuję drugi raz — sprawdź w oknie, czy zakup przeszedł, i opublikuj ręcznie.` }, bought: true };
  }

  /** Kroki publikacji na stronie tokena (konto już zalogowane): pozycja ≥ $1 → „+” → Callout → tekst → publikacja → potwierdzenie. */
  private async calloutSteps(page: Page, args: PumpOpenArgs): Promise<CalloutOpenResult> {
    const { stop, bought } = await this.ensurePosition(page, args);
    if (stop) return stop;
    const prefix = bought ? `Kupiłem pozycję za ${usd(args.buyUsd ?? 0)}. ` : '';
    const withPrefix = (r: CalloutOpenResult): CalloutOpenResult => (prefix ? { ...r, message: prefix + r.message, bought: true } : r);
    let r = await this.publishCallout(page, args);
    // świeżo kupiona pozycja: okienko calloutu liczy posiadanie w chwili otwarcia, więc czekanie przy otwartym okienku
    // nie pomaga („przycisk Call nieaktywny, wymaga $1” mimo zakupu za $1.20). Zamykamy, przeładowujemy i próbujemy ponownie.
    for (let attempt = 0; (bought || !!args.prefunded) && attempt < 2 && r.status === 'partial' && /wymaga posiadania/.test(r.message); attempt++) {
      await page.keyboard.press('Escape').catch(() => undefined);
      await sleep(6000);
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await sleep(3000);
      r = await this.publishCallout(page, args);
    }
    return withPrefix(r);
  }

  /** „+” obok profilu → Callout → tekst → (zdjęcie) → publikacja → potwierdzenie; do komunikatu dopisuje los zdjęcia. */
  private async publishCallout(page: Page, args: PumpOpenArgs): Promise<CalloutOpenResult> {
    const note = { text: '' };
    const r = await this.publishSteps(page, args, note);
    return note.text ? { ...r, message: r.message + note.text } : r;
  }

  private async publishSteps(page: Page, args: PumpOpenArgs, note: { text: string }): Promise<CalloutOpenResult> {
    {
      const create = await findCreateButton(page);
      if (!create) return { status: 'partial', message: 'Nie znalazłem przycisku „+” (Create) obok profilu na pump.fun. Kliknij go ręcznie → Callout i wklej tekst (jest w schowku).' };
      // pola tekstu widoczne PRZED otwarciem okienka (np. komentarze na stronie tokena) — tych nie wolno użyć
      await markPageFields(page);
      await clickElement(create);

      // pozycja „Callout” w menu „+”: menu otwiera się z animacją, a pozycja ma zwykle ikonę i opis pod nazwą — dokładne
      // porównanie całego tekstu po 0,6 s jej nie znajdowało (sesja 52). Gdy menu się nie otworzyło — „+” jeszcze raz.
      let option = await findMenuOption(page, CALLOUT_LABELS[0]!);
      if (!option) {
        const again = await findCreateButton(page);
        if (again) {
          await clickElement(again);
          option = await findMenuOption(page, CALLOUT_LABELS[0]!);
        }
      }
      if (!option) return { status: 'partial', message: 'Nie znalazłem opcji „Callout” po kliknięciu „+”. Wybierz ją ręcznie i wklej tekst (jest w schowku).' };
      await clickElement(option);

      let field: ElementHandle | null = null;
      for (const end = Date.now() + 8000; !field && Date.now() < end; ) {
        await sleep(300);
        field = await findCalloutField(page);
      }
      // strona jeszcze się ładowała (szare szkielety, brak panelu kupna) i kliknięcie „Callout” nic nie otworzyło —
      // zrzut z sesji 23:11 nie miał żadnego okienka. Jeszcze raz: „+” → Callout, z dłuższym czekaniem.
      if (!field) {
        await page.keyboard.press('Escape').catch(() => undefined);
        await sleep(1500);
        const again = await findCreateButton(page);
        if (again) {
          await markPageFields(page);
          await clickElement(again);
          const opt = await findMenuOption(page, CALLOUT_LABELS[0]!);
          if (opt) {
            await clickElement(opt);
            for (const end = Date.now() + 12_000; !field && Date.now() < end; ) {
              await sleep(400);
              field = await findCalloutField(page);
            }
          }
        }
      }
      if (!field) return { status: 'partial', message: 'Okienko calloutu jest otwarte, ale nie znalazłem w nim pola tekstu. Wklej tekst ręcznie (jest w schowku).' };
      await focusField(field);
      await field.type(args.text);
      await sleep(300);

      // zdjęcie z panelu (losowane z małą szansą): ikonka zdjęcia → plik. Gdy się nie uda — post idzie bez zdjęcia
      let imageAttached = false;
      if (args.imagePath) {
        const shown = path.basename(args.imagePath).replace(/^\d{13}-[0-9a-f]{6}-/, '');
        const why = await attachImage(page, field, args.imagePath).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
        imageAttached = why === null;
        note.text = imageAttached ? ` Ze zdjęciem ${shown}.` : ` Zdjęcia ${shown} nie dodałem (${why}) — callout bez zdjęcia.`;
      }

      const submit = await findSubmitNear(field);
      if (!submit) {
        const info = await dialogInfo(field);
        const list = info.buttons.length ? ` Przyciski obok pola: ${info.buttons.map((b) => `„${b}”`).join(', ')}.` : ' Obok pola nie ma żadnych przycisków.';
        return {
          status: 'partial',
          message: `Tekst jest wstawiony, ale w okienku calloutu nie znalazłem przycisku publikacji. Pole: ${info.field || '?'}.${list} Kliknij go ręcznie w oknie Chrome.`,
        };
      }
      // przycisk bywa nieaktywny chwilę po wpisaniu tekstu — czekamy do 3 s (ze zdjęciem do 20 s: wysyłanie pliku),
      // zanim uznamy, że strona nie pozwala opublikować
      const isOff = () => submit.evaluate((b: any) => !!b.disabled || b.getAttribute('aria-disabled') === 'true').catch(() => true);
      for (const end = Date.now() + (imageAttached ? 20_000 : 3000); (await isOff()) && Date.now() < end; ) await sleep(300);
      // pump.fun: jeden aktywny callout na token z jednego konta („You already have a live callout for $X. Post an update
      // to it instead”, sesja 54) — publikujemy wtedy AKTUALIZACJĘ istniejącego calloutu (tak radzi sama strona)
      // 10.12 (petiteniga): przycisk „Call $X” bywa AKTYWNY mimo komunikatu o aktywnym calloucie — kliknięcie nic nie
      // publikuje; sprawdzamy komunikat zawsze, nie tylko przy nieaktywnym przycisku
      if (LIVE_CALLOUT_RE.test((await dialogInfo(field)).text)) {
        return this.postUpdate(page, field, args);
      }
      // „wymaga posiadania $1 … obecnie posiadasz $0.00”: pozycja kupiona pod callout chwilę temu — pump.fun widzi ją
      // z opóźnieniem; czekamy do 30 s. Tylko gdy strona pisze, ile posiadasz — sama informacja „requires holding $1”
      // jest w okienku zawsze i wcześniej kosztowała 30 s przy każdym nieaktywnym przycisku
      // 10.12 (MikeyyGOAT): przycisk „Call” bywa AKTYWNY mimo „You currently hold $0.18” — kliknięcie nic nie publikuje.
      // Czekamy (do 30 s) niezależnie od przycisku. Pozycja jest, gdy: napis zniknie, kwota ≥ minimum albo przycisk, który
      // był nieaktywny, sam się odblokuje (tak pump.fun robi po zakupie — napis „posiadasz $0.00” potrafi zostać).
      // Gdy pozycja nie dotrze — nie klikamy, auto bierze inne konto (no_position).
      const heldUsd = async (): Promise<number | null> => {
        const text = (await dialogInfo(field).catch(() => ({ text: '' }))).text;
        if (!HOLDING_LAG_RE.test(text)) return null;
        // „$0.18.” — kropka na końcu zdania nie jest częścią kwoty
        const m = /(?:hold|own|have|posiadasz)\s*\$\s?(\d+(?:[.,]\d+)?)/i.exec(text);
        const v = m ? Number(m[1]!.replace(',', '.')) : 0;
        return Number.isFinite(v) ? v : 0;
      };
      const wasOff = await isOff();
      const short = async () => {
        const h = await heldUsd();
        if (h === null || h >= PUMP_MIN_POSITION_USD) return false;
        return !(wasOff && !(await isOff()));
      };
      if (await short()) {
        for (const end = Date.now() + 30_000; (await short()) && Date.now() < end; ) await sleep(1000);
        if (await short()) {
          const h = await heldUsd();
          return {
            status: 'no_position',
            message: `pump.fun: pozycja za mała do calloutu (masz ${usd(h ?? 0)}, wymagane ${usd(PUMP_MIN_POSITION_USD)}) — zakup pod callout nie dotarł w 30 s. Nie publikuję z tego konta.`,
          };
        }
      }
      if (await isOff()) {
        const label = await submit.evaluate((b: any) => (b.textContent || '').replace(/\s+/g, ' ').trim()).catch(() => '');
        const info = await dialogInfo(field);
        const hint = /aktywne ogłoszenie|active callout|already have an active/i.test(info.text)
          ? ' pump.fun pisze, że masz już aktywny callout dla tego tokena — zamiast nowego trzeba dodać aktualizację („Zaktualizuj swoje ogłoszenie”).'
          : /wymaga posiadania|requires holding|must hold/i.test(info.text)
            ? ` pump.fun wymaga posiadania co najmniej ${usd(PUMP_MIN_POSITION_USD)} tego tokena.`
            : '';
        return { status: 'partial', message: `Tekst jest wstawiony, ale przycisk „${label || 'publikacji'}” jest nieaktywny.${hint} Sprawdź okno Chrome.` };
      }
      await clickElement(submit);

      // sukces dopiero, gdy okienko się zamknie, a tekst pojawi się na stronie — samo kliknięcie niczego nie dowodzi
      const snippet = args.text.replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      const end = Date.now() + this.confirmMs;
      let closed = false;
      let promoSkipped = false;
      let closedAt = 0;
      while (Date.now() < end) {
        // okienko zamknięte = pump.fun przyjął post; bez przeładowań strony (każde szło przez wolny tunel domowy i przy
        // kilkunastu kontach naraz zapychało go) — najwyżej 3 s na tekst na liście, potem sukces i tak
        if (closed && Date.now() - closedAt > 3000) break;
        // pump.fun po kliknięciu „Call” potrafi pokazać okienko „Have a referral or promo code?” nad calloutem — klikamy
        // „Skip” i publikujemy jeszcze raz (inaczej okienko calloutu zostawało otwarte, a post nie wychodził)
        if (!promoSkipped && (await skipPromoDialog(page).catch(() => false))) {
          promoSkipped = true;
          await sleep(800);
          if (await fieldStillOpen(field)) await clickElement(submit).catch(() => undefined);
        }
        if (!closed && !(await fieldStillOpen(field))) {
          closed = true;
          closedAt = Date.now();
        }
        if (closed && (await textVisibleOnPage(page, snippet).catch(() => false))) {
          return { status: 'ready', message: 'Callout opublikowany — widać go na stronie pump.fun.' };
        }
        await sleep(400);
      }
      if (!closed) {
        // komunikat o aktywnym calloucie pojawił się dopiero po kliknięciu — publikujemy aktualizację
        if (LIVE_CALLOUT_RE.test((await dialogInfo(field).catch(() => ({ text: '' }))).text)) return this.postUpdate(page, field, args);
        return {
          status: 'partial',
          message: 'Kliknąłem przycisk publikacji, ale okienko calloutu dalej jest otwarte — pump.fun mógł odrzucić post (np. limit albo za długi tekst). Sprawdź okno Chrome.',
        };
      }
      // okienko zamknięte po kliknięciu „Call” = pump.fun przyjął callout (sprawdzone na żywo: callouty się pojawiają,
      // tylko lista na stronie tokena odświeża się z opóźnieniem) — wynik udany, zielony
      return { status: 'ready', message: 'Callout opublikowany — okienko się zamknęło (pump.fun przyjął post; na liście tokena może pojawić się z opóźnieniem).' };
    }
  }

  /**
   * Aktualizacja istniejącego calloutu (konto ma już aktywny callout na tym tokenie): „Update your callout” /
   * „Zaktualizuj swoje ogłoszenie” → pole aktualizacji → tekst → wysłanie → potwierdzenie. Okienko aktualizacji może być
   * nowym polem albo tym samym polem z innym przyciskiem — obsługujemy oba. Bez przycisku aktualizacji: `duplicate`
   * (auto-publikacja nie wraca do tego konta w tej sesji).
   */
  private async postUpdate(page: Page, field: ElementHandle, args: PumpOpenArgs): Promise<CalloutOpenResult> {
    const r = await this.postUpdateInDialog(page, field, args);
    return { ...r, liveCallout: true };
  }

  private async postUpdateInDialog(page: Page, field: ElementHandle, args: PumpOpenArgs): Promise<CalloutOpenResult> {
    const opener = await field
      .evaluateHandle(
        (node: any, src: string, dialogSel: string) => {
          const re = new RegExp(src, 'i');
          const box = node.closest(dialogSel) ?? (globalThis as any).document.body;
          const label = (b: any) => String(b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          return [...box.querySelectorAll('button, [role="button"], a')].find((b: any) => b.getClientRects().length > 0 && re.test(label(b))) ?? null;
        },
        UPDATE_OPEN_RE.source,
        DIALOG_SEL,
      )
      .then((h) => h.asElement() as ElementHandle | null);
    if (!opener) {
      return { status: 'duplicate', message: 'To konto ma już aktywny callout dla tego tokena na pump.fun, a w okienku nie ma przycisku aktualizacji — trzeba innego konta.' };
    }
    // pola widoczne teraz (w tym pole calloutu) — po kliknięciu szukamy NOWEGO pola aktualizacji
    await markPageFields(page);
    await clickElement(opener);

    let target: ElementHandle | null = null;
    let submit: ElementHandle | null = null;
    const updateSubmitNear = (f: ElementHandle) =>
      f
        .evaluateHandle(
          (node: any, src: string, openSrc: string, dialogSel: string) => {
            const re = new RegExp(src, 'i');
            const openRe = new RegExp(openSrc, 'i');
            const label = (b: any) => String(b.textContent || b.value || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
            let scope = node.parentElement;
            while (scope) {
              const btn = [...scope.querySelectorAll('button, [role="button"], input[type="submit"]')].find(
                (b: any) => b.getClientRects().length > 0 && re.test(label(b)) && !openRe.test(label(b)),
              );
              if (btn) return btn;
              if (scope.matches?.(dialogSel)) break;
              scope = scope.parentElement;
            }
            return null;
          },
          UPDATE_SUBMIT_RE.source,
          UPDATE_OPEN_RE.source,
          DIALOG_SEL,
        )
        .then((h) => h.asElement() as ElementHandle | null);
    const enabled = (b: ElementHandle) => b.evaluate((x: any) => !x.disabled && x.getAttribute('aria-disabled') !== 'true').catch(() => false);
    // 10.12 (Pieselelel): „Update your callout” bywa, że tylko zamyka okienko — właściwe okienko aktualizacji otwiera
    // wtedy link „Update callout” pod calloutem konta w panelu po prawej (to NIE „Add an update”, notatka do zakupu)
    const start = Date.now();
    let linkClicked = false;
    for (const end = Date.now() + 15_000; !target && Date.now() < end; ) {
      await sleep(300);
      if (!linkClicked && Date.now() - start > 2500 && !(await page.$(DIALOG_SEL).then((d) => d?.isVisible() ?? false).catch(() => false))) {
        const link = await page
          .evaluateHandle((dialogSel: string) => {
            const label = (b: any) => String(b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
            return (
              [...(globalThis as any).document.querySelectorAll('button, [role="button"], a')].find(
                (b: any) => b.getClientRects().length > 0 && !b.closest(dialogSel) && /^update callout$/i.test(label(b)),
              ) ?? null
            );
          }, DIALOG_SEL)
          .then((h) => h.asElement() as ElementHandle | null)
          .catch(() => null);
        if (link) {
          linkClicked = true;
          await clickElement(link);
          continue;
        }
      }
      // wariant 0 (10.12): pole aktualizacji rozpoznane po opisie — pump.fun bywa, że podmienia je w TYM SAMYM elemencie,
      // więc „nowe pole” go nie widziało i bot kończył bez wysłania
      const byHint = await findUpdateField(page);
      if (byHint) {
        target = byHint;
        break;
      }
      // wariant 1: nowe pole aktualizacji
      const fresh = await findCalloutField(page);
      if (fresh) {
        target = fresh;
        break;
      }
      // wariant 2: to samo pole, ale przycisk wysłania aktualizacji jest już aktywny
      if (await fieldStillOpen(field)) {
        const b = await updateSubmitNear(field);
        if (b && (await enabled(b))) {
          target = field;
          submit = b;
        }
      }
    }
    if (!target) {
      return { status: 'partial', message: 'Kliknąłem „Update your callout”, ale nie pojawiło się pole aktualizacji. Sprawdź okno Chrome.' };
    }
    const targetText = await target.evaluate((el: any) => String(el.value ?? el.textContent ?? '').trim()).catch(() => '');
    if (target !== field || !targetText) {
      await focusField(target);
      await target.type(args.text);
      await sleep(300);
    }
    submit ??= await updateSubmitNear(target);
    // pump.fun: w okienku aktualizacji przycisk wysłania nazywa się tak samo jak otwierający („Update callout”)
    if (!submit) {
      submit = await target
        .evaluateHandle(
          (node: any, openSrc: string, dialogSel: string, opened: any) => {
            const re = new RegExp(openSrc, 'i');
            const box = node.closest(dialogSel) ?? node.parentElement;
            const label = (b: any) => String(b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
            return [...(box?.querySelectorAll('button, [role="button"]') ?? [])].find((b: any) => b !== opened && b.getClientRects().length > 0 && re.test(label(b))) ?? null;
          },
          UPDATE_OPEN_RE.source,
          DIALOG_SEL,
          opener,
        )
        .then((h) => h.asElement() as ElementHandle | null)
        .catch(() => null);
    }
    if (!submit) {
      const info = await dialogInfo(target);
      const list = info.buttons.length ? ` Przyciski obok pola: ${info.buttons.map((b) => `„${b}”`).join(', ')}.` : '';
      return { status: 'partial', message: `Tekst aktualizacji jest wstawiony, ale nie znalazłem przycisku wysłania.${list} Sprawdź okno Chrome.` };
    }
    for (const end = Date.now() + 3000; !(await enabled(submit)) && Date.now() < end; ) await sleep(300);
    if (!(await enabled(submit)) && HOLDING_LAG_RE.test((await dialogInfo(target)).text)) {
      for (const end = Date.now() + 30_000; !(await enabled(submit)) && Date.now() < end; ) await sleep(1000);
    }
    if (!(await enabled(submit))) {
      const label = await submit.evaluate((b: any) => (b.textContent || '').replace(/\s+/g, ' ').trim()).catch(() => '');
      return { status: 'partial', message: `Tekst aktualizacji jest wstawiony, ale przycisk „${label || 'wysłania'}” jest nieaktywny. Sprawdź okno Chrome.` };
    }
    await clickElement(submit);

    const snippet = args.text.replace(/\s+/g, ' ').trim().slice(0, 60);
    let closed = false;
    for (const end = Date.now() + this.confirmMs; Date.now() < end; ) {
      if (!closed && !(await fieldStillOpen(target))) closed = true;
      if (closed && (await textVisibleOnPage(page, snippet).catch(() => false))) {
        return { status: 'ready', message: 'Aktualizacja calloutu opublikowana (konto miało już callout na tym tokenie) — widać ją na stronie pump.fun.' };
      }
      await sleep(400);
    }
    if (!closed) {
      return { status: 'partial', message: 'Kliknąłem wysłanie aktualizacji, ale okienko dalej jest otwarte — pump.fun mógł ją odrzucić. Sprawdź okno Chrome.' };
    }
    return { status: 'ready', message: 'Aktualizacja calloutu opublikowana — okienko się zamknęło (pump.fun przyjął post).' };
  }

  async close(): Promise<void> {
    // najpierw zapominamy przeglądarkę: zdarzenie `disconnected` z naszego własnego zamknięcia (np. przejście okno ↔ tło)
    // nie może wyglądać jak zamknięcie okna przez użytkownika
    this.stopLoginWatch();
    this.clearIdleClose();
    const browser = this.browser;
    this.browser = null;
    this.page = null;
    if (!browser) return this.closing ?? undefined;
    // kolejny start na tym profilu czeka, aż Chrome naprawdę się zamknie (zwolni profil)
    const closing = browser.close().catch(() => undefined);
    this.closing = closing;
    await closing;
    if (this.closing === closing) this.closing = null;
  }
}

// ---------------------------------------------------------------------------
//  Manager wielu przeglądarek
// ---------------------------------------------------------------------------
export class PumpCalloutManager {
  private browsers = new Map<string, PumpCalloutBrowser>();
  private dataDir: string;
  private opts: Omit<PumpCalloutOptions, 'walletAddress'>;

  /** `opts.holdingsUsd` — sprawdzanie pozycji (wymóg $1) dla adresu portfela każdego konta */
  constructor(dataDir: string, opts: Omit<PumpCalloutOptions, 'walletAddress'> = {}) {
    this.dataDir = dataDir;
    this.opts = opts;
  }

  private getProfileDir(address: string): string {
    return path.join(this.dataDir, 'pumpfun-chrome', address);
  }

  private getOrCreate(address: string): PumpCalloutBrowser {
    if (!this.browsers.has(address)) {
      const profileDir = this.getProfileDir(address);
      this.browsers.set(address, new PumpCalloutBrowser(profileDir, { ...this.opts, walletAddress: address }));
    }
    return this.browsers.get(address)!;
  }

  async checkLogin(address: string, display: string | null = null): Promise<PumpLoginStatus> {
    const b = this.getOrCreate(address);
    b.setWindowDisplay(display);
    return b.checkLogin();
  }

  async loginStatusIfOpen(address: string): Promise<PumpLoginStatus> {
    return this.getOrCreate(address).loginStatusIfOpen();
  }

  async open(address: string, args: PumpOpenArgs, display: string | null = null, opts: CalloutRunOpts = {}): Promise<CalloutOpenResult> {
    const b = this.getOrCreate(address);
    b.setWindowDisplay(display);
    return b.open(args, opts);
  }

  async getAllStatuses(addresses: string[]): Promise<{ address: string; status: PumpLoginStatus }[]> {
    const results = await Promise.allSettled(
      addresses.map(async (addr) => {
        const b = this.getOrCreate(addr);
        // jedno wolno startujące konto nie wstrzymuje odpowiedzi dla wszystkich (patrz SiteCalloutManager.getAllStatuses)
        const status = await withTimeout(b.loginStatusIfOpen(), STATUS_TIMEOUT_MS, () => b.quickStatus());
        return { address: addr, status };
      })
    );
    return results.map((r, i) => {
      if (r.status === 'fulfilled') return r.value;
      return { address: addresses[i], status: { state: 'unknown', account: null, message: 'Błąd podczas odczytu stanu' } as PumpLoginStatus };
    });
  }

  async closeAll(): Promise<void> {
    for (const [, browser] of this.browsers) {
      try {
        await browser.close();
      } catch {}
    }
    this.browsers.clear();
  }
}

// ---------------------------------------------------------------------------
//  Endpointy API
// ---------------------------------------------------------------------------
const openPumpBody = z.object({
  text: z.string().trim().min(1, 'Tekst calloutu jest pusty').max(2200),
  /** adres tokena albo link (pump.fun/coin/…, gmgn.ai/…, fomo.family/…, dexscreener…) — wkleja użytkownik */
  tokenAddress: z.string().trim().max(300).nullable().default(null),
  chain: z.string().max(40).nullable().default(null),
  botAddress: z.string().trim().min(1, 'Wskaż adres bota'),
  /** kwota zakupu (USD), gdy portfel ma mniej niż $1 tego tokena — pump.fun wymaga tego do calloutu */
  buyUsd: z.coerce
    .number()
    .min(PUMP_MIN_POSITION_USD, `Pozycja na pump.fun musi mieć co najmniej $${PUMP_MIN_POSITION_USD} — inaczej nie da się opublikować calloutu`)
    .max(PUMP_MAX_BUY_USD, `Maksymalnie $${PUMP_MAX_BUY_USD} na jeden zakup z panelu`)
    .default(2),
});

/** `rule`: reguły platformy z ustawień auto-calloutów — które portfele mogą publikować na pump.fun. */
export function registerCalloutRoutes(app: FastifyInstance, manager: PumpCalloutManager, hold: CalloutHoldDeps, rule?: (address: string) => { refused: string | null; minUsd: number; buyUsd: number }): void {
  app.get('/api/callout/bots-login', async (req) => {
    const addrsParam = (req.query as any)?.addrs as string | undefined;
    if (!addrsParam) return [];
    const addresses = addrsParam.split(',').map((a) => a.trim()).filter(Boolean);
    if (addresses.length === 0) return [];
    return manager.getAllStatuses(addresses);
  });

  app.post('/api/callout/bot-login', async (req) => {
    const { address } = req.body as { address?: string };
    if (!address || typeof address !== 'string') throw new UserError('Podaj adres bota.');
    return manager.checkLogin(address, requestDisplay(req));
  });

  // osobne ekrany serwera dla kilku osób (panel pokazuje wybór „Mój ekran”, gdy jest ich więcej niż jeden)
  app.get('/api/callout/screens', async () => ({ screens: availableScreens() }));

  app.post('/api/callout/open-pump', async (req) => {
    const parsed = openPumpBody.safeParse(req.body ?? {});
    if (!parsed.success) throw new UserError(formatZodError(parsed.error));
    const body = parsed.data;
    const refused = rule?.(body.botAddress).refused;
    if (refused) throw new UserError(refused);
    // pump.fun ma tylko tokeny Solany: z wklejonego adresu albo linku bierzemy adres Solany
    if (body.tokenAddress) {
      const token = parseTokenInput(body.tokenAddress);
      if (!token) throw new UserError('To nie wygląda na adres tokena ani link do niego.');
      // token z BNB: pump.fun kupuje go za SOL konta (wymiana międzyłańcuchowa), pozycję widać tylko na stronie —
      // bot nie kupuje pod callout i niczego po nim nie sprzedaje (tokeny nie leżą na portfelu Solany konta)
      if (token.kind !== 'solana') {
        return withCalloutHold(
          hold,
          body.botAddress,
          () => manager.open(body.botAddress, { text: body.text, tokenAddress: token.address, isSolana: false, evm: true, buyUsd: body.buyUsd }, requestDisplay(req)),
          { tokenAddress: token.address, chain: null, needsPosition: false },
        );
      }
      // pozycja pod callout: bot sam kupuje za buyUsd, gdy portfel ma mniej niż $1 tokena (wymóg pump.fun)
      return withCalloutHold(hold, body.botAddress, () => manager.open(body.botAddress, { text: body.text, tokenAddress: token.address, isSolana: true, buyUsd: body.buyUsd }, requestDisplay(req)), {
        tokenAddress: token.address,
        minUsd: PUMP_MIN_POSITION_USD,
        buyUsd: body.buyUsd,
        // po publikacji sprzedajemy pozycję kupioną pod ten callout (przez bota albo „kup za” na stronie)
        sellAfter: true,
        chain: 'solana',
      });
    }
    return withCalloutHold(hold, body.botAddress, () => manager.open(body.botAddress, { text: body.text, tokenAddress: null, isSolana: false }, requestDisplay(req)));
  });
}