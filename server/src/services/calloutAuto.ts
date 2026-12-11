import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fillTemplate } from '../../../shared/calloutTemplates.ts';
import { CALLOUT_TIER_LABEL, CALLOUT_TIER_RULES, FOMO_MIN_VISIBLE_USD, GMGN_MIN_HOLD_USD, tierAllowed, type CalloutTierRule } from '../../../shared/calloutPlatforms.ts';
import type { SessionRecord } from '../../../shared/types.ts';
import { formatZodError } from '../config/schema.ts';
import { logger } from '../core/logger.ts';
import { UserError } from '../core/util.ts';
import type { CalloutOpenResult } from './pumpCalloutBrowser.ts';
import { platformBalance, sellPlatformBuy, type PlatformFunding, type PlatformSeller } from './calloutPositionGuard.ts';
import type { FomoPositionBook } from './fomoPositions.ts';
import { DROP_GUARD_SAMPLE_MS, dropGuardSchema, dropGuardStatus, isPaused, loadDropGuardState, observePrice, type DropGuardState, type DropGuardStatus } from './calloutDropGuard.ts';

// Auto-publikacja calloutów po stronie serwera. Wcześniej robiła to karta przeglądarki ze stroną Callout — bez
// otwartego panelu (zamknięty tunel, inna podstrona, uśpiona karta) nic się nie publikowało. Teraz serwer sam, przy
// działającej sesji, każdą włączoną platformę osobno ~N razy na minutę (kilka publikacji naraz): losuje zalogowane konto, OD RAZU blokuje
// sprzedaż z tego portfela, a jeśli portfel nie ma pozycji w tokenie sesji — sam ją otwiera (zakup pod callout, zamiast
// czekać, aż silnik akurat coś na nim kupi), potem odczekuje losowe 1–4 s i publikuje wylosowany szablon.
// Bez działającej sesji cel to token wklejony w zakładce Callout (CA) — wtedy bot niczego sam nie kupuje ani nie blokuje:
// pozycję otwiera strona platformy przy publikacji (pump.fun i FOMO kupują za kwotę z ustawień, jak przy ręcznym calloucie).

export type AutoPlatform = 'pumpfun' | 'gmgn' | 'fomo';
export const AUTO_PLATFORMS: AutoPlatform[] = ['pumpfun', 'gmgn', 'fomo'];
const PLATFORM_LABEL: Record<AutoPlatform, string> = { pumpfun: 'pump.fun', gmgn: 'GMGN', fomo: 'FOMO' };

const META_KEY = 'callout.auto';
const LAST_PUBLISHED_KEY = 'callout.lastPublished';
/**
 * Które konto opublikowało już callout na którym tokenie (platforma → token → konto → czas), w meta — przeżywa restart
 * i nową sesję. Kolejka: najpierw konta, które na tym tokenie calloutu jeszcze nie mają, dopiero potem aktualizacje.
 */
const POSTED_ON_TOKEN_KEY = 'callout.postedOnToken';
/** ile ostatnich tokenów pamiętamy na platformę (starsze wypadają) */
const POSTED_TOKENS_MAX = 30;
const TEXT_USED_KEY = 'callout.textUsed';
/** maks. czas na wykonanie zakupu pod callout (zlecenie w kolejce + transakcja w sieci) */
export const OPEN_POSITION_TIMEOUT_MS = 120_000;
const ORDER_POLL_MS = 1_000;
/** krótka losowa przerwa przed publikacją (było 5–15 s — pozycja pod callout niepotrzebnie czekała z zablokowaną sprzedażą) */
export const PUBLISH_DELAY_MIN_MS = 1_000;
export const PUBLISH_DELAY_MAX_MS = 4_000;
/** blokada sprzedaży wygasa sama po CALLOUT_HOLD_MAX_MS (90 s) — przy dłuższej publikacji odnawiamy ją co tyle */
const HOLD_RENEW_MS = 30_000;
/**
 * Maks. czas samej publikacji (strona, logowanie, klikanie). Po nim przestajemy czekać i ZWALNIAMY blokadę sprzedaży —
 * wcześniej zawieszona publikacja trzymała blokadę (odnawianą co 30 s) bez końca, a pozycja pod callout nie mogła się zamknąć.
 */
export const PUBLISH_TIMEOUT_MS = 120_000;
/** pump.fun na tokenie z BNB: zakup przez stronę + publikacja */
export const PUMP_EVM_PUBLISH_TIMEOUT_MS = 240_000;
/** ile kont na platformę próbujemy opublikować w jednej rundzie (gdy pozycja zamknie się w trakcie odliczania) */
const MAX_PUBLISH_ATTEMPTS = 3;
/** sprzedaż tokenów kupionych przez stronę platformy — dłużej nie trzymamy miejsca w harmonogramie (sprzedaż idzie dalej) */
export const PLATFORM_SELL_TIMEOUT_MS = 45_000;
/** wyniki publikacji, po których warto spróbować innego konta tej samej platformy w tej samej rundzie */
const RETRY_OTHER_ACCOUNT = new Set<string>(['no_position', 'no_funds', 'login_required', 'duplicate']);
/** wyniki, po których konto uznajemy za „użyte” na tym tokenie (ma już callout) — kolejne rundy biorą najpierw inne */
const MARK_USED = new Set<string>(['ready', 'unconfirmed', 'duplicate']);
/** jak długo ponawiać zakup pod callout, gdy blokada jest chwilowa (saldo w trakcie odświeżania) */
export const BUY_RETRY_WINDOW_MS = 60_000;
const BUY_RETRY_MS = 2_000;
const TICK_MS = 2_000;
/** pierwsza runda po starcie sesji (albo włączeniu auto-publikacji) idzie szybko — losowo 10–30 s; kolejne co min–max minut */
export const FIRST_ROUND_MIN_MS = 10_000;
export const FIRST_ROUND_MAX_MS = 30_000;
const HISTORY_MAX = 300;
/** dziennik auto-calloutów w meta — przeżywa restart serwera (10.12: każdy restart czyścił dziennik) */
const HISTORY_KEY = 'callout.history';
/** hamulec spadku: próbki ceny i stan wstrzymania — przeżywa restart (inaczej po restarcie w trakcie zjazdu callouty ruszałyby od nowa) */
const DROP_GUARD_KEY = 'callout.dropGuard';
/** platformy, które hamulec spadku wstrzymuje (11.12: FOMO ma dostać osobny mechanizm — publikuje dalej) */
/** WYŁĄCZONE (11.12, decyzja użytkownika): hamulec spadku nie wstrzymuje już calloutów; kod zostaje nieaktywny. */
const DROP_GUARD_ON = false;
const DROP_GUARD_PLATFORMS: ReadonlySet<AutoPlatform> = new Set<AutoPlatform>(['pumpfun', 'gmgn']);
/** zapis próbek ceny w meta najwyżej co tyle (zmiana stanu zapisuje się od razu) */
const DROP_GUARD_SAVE_MS = 60_000;

/** Token wklejony w zakładce Callout — cel auto-publikacji, gdy nie działa żadna sesja. */
export const calloutTokenSchema = z.object({ address: z.string().min(1), chain: z.string().min(1), symbol: z.string().default(''), name: z.string().default('') });
export type CalloutToken = z.infer<typeof calloutTokenSchema>;

const tierRule = z.enum(CALLOUT_TIER_RULES as [CalloutTierRule, ...CalloutTierRule[]]);

/** Kwota z zakresu platformy (min–maks.; odwrócony zakres liczy się jako min). */
export function pickRangeUsd(r: { buyMinUsd: number; buyMaxUsd: number }, rand: () => number = Math.random): number {
  const max = Math.max(r.buyMinUsd, r.buyMaxUsd);
  return Math.round((r.buyMinUsd + rand() * (max - r.buyMinUsd)) * 100) / 100;
}

export const autoConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** CA z zakładki Callout: na nim publikujemy, gdy nie działa sesja (działająca sesja ma pierwszeństwo) */
  token: calloutTokenSchema.nullable().default(null),
  /** ile calloutów na minutę na KAŻDEJ platformie (odstęp 60/N s, losowo ±35%) */
  perMinute: z.number().min(0.1).max(6).default(2),
  /** ile publikacji naraz na jednej platformie (każda z innego konta) — jedna trwa 30–70 s, więc przy 2/min potrzeba kilku */
  maxParallel: z.number().int().min(1).max(6).default(3),
  /**
   * Platformy: włącznik, które portfele publikują (`tiers`) i za ile bot kupuje pozycję pod callout. Kwoty wynikają
   * z progów widoczności: FOMO pokazuje thesis od ok. 10 USD pozycji, GMGN wymaga posiadania tokena za próg zależny
   * od tokena (np. 8 USD) — dlatego GMGN i FOMO domyślnie publikują portfele premium z większą pozycją.
   */
  platforms: z
    .object({
      pumpfun: z.object({ enabled: z.boolean().default(true), tiers: tierRule.default('all'), buyUsd: z.number().min(1).max(100).default(2) }).prefault({}),
      gmgn: z
        .object({
          enabled: z.boolean().default(true),
          tiers: tierRule.default('premium'),
          buyMinUsd: z.number().min(GMGN_MIN_HOLD_USD).max(100).default(5),
          buyMaxUsd: z.number().min(GMGN_MIN_HOLD_USD).max(100).default(10),
        })
        .prefault({}),
      fomo: z
        .object({
          enabled: z.boolean().default(true),
          tiers: tierRule.default('premium'),
          // FOMO pokazuje thesis od ok. $10 pozycji — kupujemy dokładnie minimum (było 12–15 USD)
          buyMinUsd: z.number().min(FOMO_MIN_VISIBLE_USD).max(100).default(FOMO_MIN_VISIBLE_USD),
          buyMaxUsd: z.number().min(FOMO_MIN_VISIBLE_USD).max(100).default(FOMO_MIN_VISIBLE_USD),
          /**
           * Sprzedaż pozycji spod calloutu NA STRONIE fomo (pieniądze wracają do „cash” USDC), zamiast na łańcuchu
           * (wracały jako BNB i przed kolejnym calloutem trzeba było robić most BNB→USDC). Gdy na stronie się nie uda —
           * sprzedaż na łańcuchu jak dotąd. Domyślnie wyłączone.
           */
          sellOnPage: z.boolean().default(false),
          /**
           * Co z pozycją po opublikowanym Thesis: 'sell' — sprzedaż od razu, 'timed' — trzymanie przez `holdSeconds`
           * i potem sprzedaż, 'hold' — zostaje na koncie. Feed GMGN pokazuje posty z FOMO tylko kont, które trzymają
           * token, a FOMO oznacza sprzedane jako „Closed” (10.12: po sprzedaży od razu callouty FOMO znikały z GMGN).
           */
          holdMode: z.enum(['sell', 'timed', 'hold', 'managed']).default('timed'),
          holdSeconds: z.number().int().min(5).max(86_400).default(15),
          /**
           * Tryb „managed” (11.12, services/fomoPositions.ts): pozycja trzymana losowo holdMin–holdMax minut, kolejne Thesis
           * dopisywane do niej, wyjście przez stop-loss / trailing / koniec czasu / zmianę tokena (sprzedaż na łańcuchu).
           */
          holdMinMinutes: z.number().min(1).max(24 * 60).default(20),
          holdMaxMinutes: z.number().min(1).max(24 * 60).default(40),
          stopLossPct: z.number().min(0).max(95).default(20),
          trailingPct: z.number().min(0).max(95).default(20),
          exitGapMinSec: z.number().min(0).max(3600).default(20),
          exitGapMaxSec: z.number().min(0).max(3600).default(60),
          /** pozycja poniżej progu widoczności (~$10): 'topup' — strona fomo dokupuje przy Thesis; 'reopen' — sprzedaż i nowe otwarcie */
          belowMin: z.enum(['topup', 'reopen']).default('topup'),
        })
        .prefault({}),
    })
    .prefault({}),
  /** wstrzymanie auto-calloutów przy dużym spadku ceny i samo wznowienie po odbiciu — services/calloutDropGuard.ts */
  dropGuard: dropGuardSchema,
});
export type AutoConfig = z.infer<typeof autoConfigSchema>;

export interface AutoHistoryItem {
  at: number;
  platform: string;
  account: string | null;
  status: CalloutOpenResult['status'] | 'skipped';
  message: string;
  /** strona platformy kupiła pozycję przy publikacji (do sprzedaży po calloucie) */
  bought?: boolean;
  /** FOMO sprzedało już tę pozycję na stronie (pieniądze w „cash”) */
  soldOnPage?: boolean;
  /** konto ma już callout na tym tokenie (strona to napisała), także gdy aktualizacja nie wyszła */
  liveCallout?: boolean;
}

export interface AutoStatus {
  /** + minMinutes/maxMinutes: odstęp wyliczony z tempa — dla starszego panelu, który pokazuje „co X–Y min” */
  config: AutoConfig & { minMinutes: number; maxMinutes: number };
  sessionRunning: boolean;
  /** na czym teraz publikujemy: token sesji albo wklejony CA; null = brak celu (ani sesji, ani CA) */
  target: { source: 'session' | 'ca'; address: string; chain: string; symbol: string | null } | null;
  /** każda platforma: ile kont może teraz publikować (poziom, sieć, sesja) i powód, gdy nie publikuje */
  platformInfo: Record<AutoPlatform, { wallets: number; reason: string | null }>;
  nextAt: number | null;
  running: boolean;
  current: string | null;
  history: AutoHistoryItem[];
  /** hamulec spadku ceny: czy callouty są wstrzymane i co musi się stać, żeby ruszyły */
  dropGuard?: DropGuardStatus;
}

export interface AutoWallet {
  id: number;
  address: string;
  label: string;
  /** poziom portfela (brak = zwykły) — platforma może publikować tylko z wybranych poziomów (`tiers`) */
  tier?: 'standard' | 'premium';
}

/** Na czym publikujemy: token działającej sesji albo wklejony CA (session = null — bez handlu bota). */
export interface AutoTarget {
  key: string;
  chain: string;
  tokenAddress: string;
  symbol: string | null;
  session: SessionRecord | null;
}

/** Jedna platforma: kto jest zalogowany i jak opublikować. */
export interface AutoDriver {
  /** sieć sesji (solana, bsc, base, ethereum…) obsługiwana przez platformę */
  supports(chain: string): boolean;
  loggedIn(addresses: string[]): Promise<Set<string>>;
  /** `opts.prefunded` — bot kupił już pozycję pod ten callout (strona ma jej nie dokupywać) */
  publish(address: string, target: AutoTarget, text: string, cfg: AutoConfig, opts?: { prefunded?: boolean }): Promise<CalloutOpenResult>;
  /** minimalna wartość pozycji (USD), z jaką platforma pozwala opublikować callout (pump.fun: $1); brak = dowolna pozycja */
  minPositionUsd?(cfg: AutoConfig): number;
  /** kwota zakupu pod callout, gdy pozycji brak albo jest poniżej minimum (z zapasem na opłaty i poślizg) */
  positionBuyUsd?(cfg: AutoConfig): number;
  /** platforma sama kupuje pozycję przy publikacji (FOMO: za USDC z konta) — gdy bot nie może kupić, publikujemy i tak */
  selfBuys?: boolean;
  /** false = callout nie wymaga pozycji — bot niczego nie kupuje pod callout, publikuje od razu */
  needsPosition?: boolean;
  /**
   * Strona platformy sama kupuje pozycję przy publikacji (pump.fun za „kup za”, FOMO za USDC). Bez sesji bot nic nie
   * kupuje, więc platforma wymagająca pozycji bez tej możliwości (GMGN) nie publikuje na wklejony CA.
   */
  pageBuys?: boolean;
  /**
   * FOMO: sprzedaż całej pozycji na stronie platformy (pieniądze do „cash”) — używana po czasie trzymania, gdy włączone
   * „sprzedawaj na stronie”. `soldOnPage` w wyniku = sprzedane; inaczej wywołujący sprzedaje na łańcuchu.
   */
  sellOnPage?: (address: string, target: AutoTarget) => Promise<CalloutOpenResult>;
  /**
   * Gdy pozycję kupi strona platformy (FOMO za USDC): przygotowanie środków przed publikacją (SOL → USDC) i zwrot
   * niewydanej reszty po niej (USDC → SOL) — na koncie zostaje SOL do handlu bota.
   */
  fundPlatformBuy?: (walletId: number, target: AutoTarget, cfg: AutoConfig, heldRaw: bigint | null) => Promise<PlatformFunding | null>;
  /**
   * `fundPlatformBuy` także, gdy konto ma już trochę tokena (`heldRaw` > 0) — pump.fun z BNB: resztka bywa poniżej progu
   * strony, a wtedy strona dokupiłaby za SOL; zakup bota i tak wraca na BNB po calloucie
   */
  fundWhenHolding?: boolean;
  /**
   * Czy bot kupuje pozycję pod callout w tej sieci (brak = tak). false — pozycję kupuje strona platformy także w sesji
   * (pump.fun dla tokenów z BNB: płaci z konta, wymiana międzyłańcuchowa; konta pump.fun nie handlują w sesji BNB).
   */
  botBuys?: (chain: string) => boolean;
}

export interface CalloutAutoDeps {
  getMeta: (key: string) => string | null;
  setMeta: (key: string, value: string) => void;
  activeSession: () => SessionRecord | null;
  tokenSymbol: (session: SessionRecord) => string | null;
  templates: () => string[];
  /** włączone portfele handlowe przypisane do platformy (Konta → platforma), pasujące do sieci celu */
  walletsFor: (platform: AutoPlatform, target: AutoTarget) => AutoWallet[];
  /** rozpoznanie wklejonego CA / linku (symbol, sieć) */
  resolveToken?: (input: string) => Promise<CalloutToken>;
  openPositionWalletIds: (sessionId: number) => Set<number>;
  /** z portfela wykonuje się TERAZ sprzedaż — blokada pod callout jej nie zatrzyma, pozycja zaraz zniknie */
  isSellingNow?: (walletId: number) => boolean;
  /** chwilowy powód blokady zakupu (saldo w trakcie odświeżania, dane rynku) — wtedy czekamy i ponawiamy; null = brak */
  buyBlocked?: () => string | null;
  /** zakup pod callout na tym portfelu (kontrola ryzyka; odmowa = wyjątek z powodem); zwraca id zlecenia */
  buyFor: (walletId: number, minUsd: number) => { orderId: number };
  /** wartość otwartych pozycji portfela w tokenie sesji (USD): 0 = brak pozycji, null = nieznana (brak ceny) */
  positionValueUsd: (walletId: number) => number | null;
  /** stan zlecenia (null = nie ma takiego) */
  orderStatus: (orderId: number) => { status: string; error: string | null } | null;
  hold: (walletId: number) => () => void;
  isHeld: (walletId: number) => boolean;
  /** Dokładny powód, gdy nie ma kogo wylosować; null = żadne konto nie jest zalogowane (komunikat domyślny). */
  noAccountsReason?: (platform: AutoPlatform, target: AutoTarget) => Promise<string | null>;
  /** po potwierdzonym calloucie: zlecenia sprzedaży otwartych pozycji portfela w sesji; zwraca id zleceń */
  sellPositions?: (walletId: number) => number[];
  /** tokeny, które przy publikacji kupiła strona platformy (bez sesji; FOMO za USDC) — saldo i sprzedaż przyrostu */
  platformSell?: PlatformSeller;
  /** bieżąca cena tokena celu w USD (feed sesji albo DexScreener dla CA); null = nieznana — hamulec spadku nic wtedy nie zmienia */
  priceUsd?: (target: AutoTarget) => Promise<number | null>;
  /** zapis wolumenu calloutu poza księgą sesji (zakup strony platformy / bota poza sesją, sprzedaż po calloucie) */
  recordVolume?: (v: { sessionId: number | null; platform: string; account: string | null; chain: string; tokenAddress: string; side: 'buy' | 'sell'; usd: number }) => void;
  /** zapis próby publikacji calloutu (status 'ready' = opublikowany) */
  recordEvent?: (v: { sessionId: number | null; platform: string; account: string | null; chain: string; tokenAddress: string; status: string }) => void;
  drivers: Record<AutoPlatform, AutoDriver>;
  /** księga pozycji FOMO trzymanych dłużej (tryb „managed”) */
  fomoBook?: FomoPositionBook;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** testy: krótszy limit czasu publikacji */
  publishTimeoutMs?: number;
}

export class CalloutAutoPublisher {
  private readonly d: CalloutAutoDeps;
  private cfg: AutoConfig;
  private timer: NodeJS.Timeout | null = null;
  /**
   * Harmonogram każdej platformy osobno: termin kolejnej publikacji, ile trwa teraz, sesja, w której pierwsza (szybka)
   * publikacja już ruszyła. Wcześniej była jedna wspólna runda (jeden callout na platformę, następna dopiero po
   * zakończeniu poprzedniej, czekając na najwolniejszą platformę) — najwyżej ~1 callout na minutę na platformę.
   */
  private runs: Record<AutoPlatform, { nextAt: number | null; inFlight: number; firstFor: string | null }> = {
    pumpfun: { nextAt: null, inFlight: 0, firstFor: null },
    gmgn: { nextAt: null, inFlight: 0, firstFor: null },
    fomo: { nextAt: null, inFlight: 0, firstFor: null },
  };
  /** konta wybrane przez trwające publikacje — równoległa publikacja tej samej platformy nie może ich wziąć */
  private reserved = new Set<number>();
  /** kiedy konto ostatnio próbowało publikować (platforma → id → czas) — równoległe i kolejne publikacje biorą inne konta */
  private lastTried = new Map<AutoPlatform, Map<number, number>>();
  /** Kiedy konto ostatnio opublikowało callout na platformie (wszystkie tokeny i sesje, meta) — najpierw najdawniej. */
  private lastPublished: Record<string, Record<string, number>> = {};
  /** platforma → token (adres małymi literami) → konto → czas pierwszej/ostatniej publikacji na tym tokenie */
  private postedOnToken: Record<string, Record<string, Record<string, number>>> = {};
  private history: AutoHistoryItem[] = [];
  /** hamulec spadku ceny (próbki, wstrzymanie) i stan próbkowania */
  private drop: DropGuardState;
  private dropSampleAt = 0;
  private dropSaveAt = 0;
  private dropFetching = false;
  private lastText: Partial<Record<AutoPlatform, string>> = {};
  /**
   * Kolejka tekstów: kiedy który tekst ostatnio poszedł (wszystkie platformy razem, meta — przeżywa restart). Bierzemy
   * najdawniej użyty (nieużyte najpierw), żeby dwa konta w krótkim odstępie nie wrzucały tego samego tekstu.
   */
  private textUsed: Record<string, number> = {};
  /**
   * Konta, które w bieżącej sesji już opublikowały na danej platformie (albo mają tam aktywny callout): platforma →
   * id portfela → kiedy. Wcześniej losowanie brało w kółko te same konta (sesja 54: bobby_3 trzy razy w 6 min),
   * a pump.fun pozwala na jeden aktywny callout na token z konta. Teraz najpierw konta jeszcze nieużyte.
   */
  private used: { key: string; byPlatform: Map<AutoPlatform, Map<number, number>>; blocked: Map<AutoPlatform, Set<number>> } | null = null;

  private lastTriedOn(platform: AutoPlatform): Map<number, number> {
    let m = this.lastTried.get(platform);
    if (!m) this.lastTried.set(platform, (m = new Map()));
    return m;
  }

  /**
   * Konta, które w tej sesji nie mogą już publikować na platformie (wynik `duplicate`: pump.fun — aktywny callout na tym
   * tokenie i brak możliwości aktualizacji). Pomijane w losowaniu do końca sesji.
   */
  private blockedOn(target: AutoTarget, platform: AutoPlatform): Set<number> {
    this.usedOn(target, platform);
    let b = this.used!.blocked.get(platform);
    if (!b) this.used!.blocked.set(platform, (b = new Set()));
    return b;
  }

  /** Konto ma callout na tym tokenie (opublikowało albo strona pisze, że już ma — „duplicate”). Zapis w meta. */
  private markPostedOnToken(platform: AutoPlatform, target: AutoTarget, walletId: number): void {
    const byToken = (this.postedOnToken[platform] ??= {});
    const tok = target.tokenAddress.toLowerCase();
    (byToken[tok] ??= {})[walletId] = this.now();
    // najstarsze tokeny wypadają (kolejność wstawienia = kolejność pierwszej publikacji)
    const keys = Object.keys(byToken);
    for (const k of keys.slice(0, Math.max(0, keys.length - POSTED_TOKENS_MAX))) delete byToken[k];
    this.d.setMeta(POSTED_ON_TOKEN_KEY, JSON.stringify(this.postedOnToken));
  }

  private usedOn(target: AutoTarget, platform: AutoPlatform): Map<number, number> {
    if (!this.used || this.used.key !== target.key) this.used = { key: target.key, byPlatform: new Map(), blocked: new Map() };
    let m = this.used.byPlatform.get(platform);
    if (!m) this.used.byPlatform.set(platform, (m = new Map()));
    return m;
  }

  constructor(deps: CalloutAutoDeps) {
    try {
      const h = JSON.parse(deps.getMeta(HISTORY_KEY) ?? '[]');
      if (Array.isArray(h)) this.history = h.slice(0, HISTORY_MAX);
    } catch {
      // uszkodzony zapis — zaczynamy od pustego dziennika
    }
    this.d = deps;
    this.cfg = loadConfig(deps.getMeta(META_KEY));
    this.drop = loadDropGuardState(deps.getMeta(DROP_GUARD_KEY));
    try {
      const raw = JSON.parse(deps.getMeta(LAST_PUBLISHED_KEY) ?? '{}');
      if (raw && typeof raw === 'object') this.lastPublished = raw;
      const posted = JSON.parse(deps.getMeta(POSTED_ON_TOKEN_KEY) ?? '{}');
      if (posted && typeof posted === 'object') this.postedOnToken = posted;
    } catch {}
    try {
      const raw = JSON.parse(deps.getMeta(TEXT_USED_KEY) ?? '{}');
      if (raw && typeof raw === 'object') this.textUsed = raw;
    } catch {}
  }

  /** Najdawniej użyty tekst (przy remisie losowo); oznaczany od razu, żeby równoległa runda innej platformy go nie wzięła. */
  private nextText(texts: string[]): string {
    const at = (t: string) => this.textUsed[t] ?? 0;
    const oldest = Math.min(...texts.map(at));
    const pool = texts.filter((t) => at(t) === oldest);
    const text = pool[Math.floor(this.rand() * pool.length)] ?? texts[0]!;
    this.textUsed[text] = this.now();
    // tylko bieżące teksty (stare szablony nie rosną w meta bez końca)
    this.textUsed = Object.fromEntries(Object.entries(this.textUsed).filter(([t]) => texts.includes(t)));
    this.d.setMeta(TEXT_USED_KEY, JSON.stringify(this.textUsed));
    return text;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }
  private rand(): number {
    return (this.d.random ?? Math.random)();
  }
  private sleep(ms: number): Promise<void> {
    return (this.d.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  /**
   * Zamykanie bota (restart): nie zaczynamy nowych calloutów i czekamy, aż trwające publikacje się skończą — najwyżej
   * `maxMs`. Wcześniej restart w trakcie publikacji zamykał Chrome w połowie kroku („Target closed”, „detached Frame”,
   * 10.12 16:37). True = nic już nie trwa.
   */
  async drain(maxMs: number): Promise<boolean> {
    this.stop();
    const busy = () => AUTO_PLATFORMS.some((p) => this.runs[p].inFlight > 0);
    for (const end = Date.now() + maxMs; busy() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 250));
    return !busy();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getConfig(): AutoConfig {
    return this.cfg;
  }

  private sessionTarget(s: SessionRecord): AutoTarget {
    return { key: `s:${s.id}`, chain: s.chain, tokenAddress: s.tokenAddress, symbol: this.d.tokenSymbol(s), session: s };
  }

  /** Cel publikacji: działająca sesja, a bez niej — CA wklejony w zakładce Callout. */
  target(): AutoTarget | null {
    const s = this.d.activeSession();
    if (s && s.status === 'running') return this.sessionTarget(s);
    const t = this.cfg.token;
    return t ? { key: `ca:${t.chain}:${t.address}`, chain: t.chain, tokenAddress: t.address, symbol: t.symbol || null, session: null } : null;
  }

  /** Ustawia CA do calloutów bez sesji (rozpoznaje token: sieć i symbol). */
  async setToken(input: string): Promise<AutoStatus> {
    if (!this.d.resolveToken) throw new UserError('Rozpoznawanie tokena niedostępne');
    const token = calloutTokenSchema.parse(await this.d.resolveToken(input.trim()));
    return this.save({ ...this.cfg, token });
  }

  clearToken(): AutoStatus {
    return this.save({ ...this.cfg, token: null });
  }

  private save(next: AutoConfig): AutoStatus {
    this.cfg = next;
    this.d.setMeta(META_KEY, JSON.stringify(next));
    for (const r of Object.values(this.runs)) r.nextAt = null;
    this.tick();
    return this.status();
  }

  setConfig(patch: unknown): AutoStatus {
    const parsed = autoConfigSchema.safeParse({ ...(mergeConfig(this.cfg, patch) as object), token: this.cfg.token });
    if (!parsed.success) throw new UserError(formatZodError(parsed.error));
    const next = parsed.data;
    const rateChanged = next.perMinute !== this.cfg.perMinute;
    const reenabled = next.enabled && !this.cfg.enabled;
    this.cfg = next;
    this.d.setMeta(META_KEY, JSON.stringify(next));
    // hamulec wyłączony w trakcie wstrzymania — callouty ruszają od razu, nie dopiero przy następnej cenie
    if (!next.dropGuard.enabled && this.drop.paused) {
      this.drop.paused = null;
      this.drop.lastEvent = { at: this.now(), kind: 'resume', text: 'Hamulec spadku wyłączony — callouty wznowione.' };
      this.record({ at: this.now(), platform: 'Hamulec', account: null, status: 'skipped', message: this.drop.lastEvent.text });
      this.saveDropGuard(this.now());
    }
    for (const r of Object.values(this.runs)) {
      // ponowne włączenie = znowu szybka pierwsza publikacja; zmiana tempa = nowe terminy
      if (reenabled) r.firstFor = null;
      if (!next.enabled || rateChanged || reenabled) r.nextAt = null;
    }
    this.tick();
    return this.status();
  }

  /** Ile publikacji platformy trwa teraz (np. FOMO kupuje za cash — wtedy nie ruszamy USDC kont). */
  inFlight(platform: AutoPlatform): number {
    return this.runs[platform].inFlight;
  }

  status(): AutoStatus {
    const s = this.d.activeSession();
    const t = this.target();
    const next = AUTO_PLATFORMS.map((p) => this.runs[p].nextAt).filter((t): t is number => t !== null);
    const busy = AUTO_PLATFORMS.filter((p) => this.runs[p].inFlight > 0);
    const gapMin = 60 / this.cfg.perMinute / 60;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    return {
      config: { ...this.cfg, minMinutes: round2(gapMin * 0.65), maxMinutes: round2(gapMin * 1.35) },
      sessionRunning: s?.status === 'running',
      target: t ? { source: t.session ? 'session' : 'ca', address: t.tokenAddress, chain: t.chain, symbol: t.symbol } : null,
      platformInfo: Object.fromEntries(AUTO_PLATFORMS.map((p) => [p, this.platformInfo(p, t)])) as AutoStatus['platformInfo'],
      nextAt: next.length ? Math.min(...next) : null,
      running: busy.length > 0,
      current: busy.length ? busy.map((p) => (this.runs[p].inFlight > 1 ? `${PLATFORM_LABEL[p]} ×${this.runs[p].inFlight}` : PLATFORM_LABEL[p])).join(', ') : null,
      history: this.history,
      dropGuard: DROP_GUARD_ON ? dropGuardStatus(this.drop, this.cfg.dropGuard, t?.key ?? null, this.now()) : undefined,
    };
  }

  /** Portfele platformy, które mogą teraz publikować: przypisane do platformy, z sesji/sieci celu i dozwolonego poziomu. */
  private eligibleWallets(platform: AutoPlatform, target: AutoTarget): AutoWallet[] {
    const rule = this.cfg.platforms[platform].tiers;
    return this.d.walletsFor(platform, target).filter((w) => tierAllowed(rule, w.tier));
  }

  /** Bez sesji bot nic nie kupuje — platforma wymagająca pozycji musi umieć kupić ją sama (strona). */
  private canPublishWithoutBot(platform: AutoPlatform): boolean {
    const d = this.d.drivers[platform];
    return d.needsPosition === false || !!d.pageBuys;
  }

  /** Dla panelu: ile kont platformy może teraz publikować i dlaczego platforma nie publikuje (null = publikuje). */
  private platformInfo(platform: AutoPlatform, target: AutoTarget | null): { wallets: number; reason: string | null } {
    const cfg = this.cfg.platforms[platform];
    if (!target) return { wallets: 0, reason: null };
    if (!this.d.drivers[platform].supports(target.chain)) return { wallets: 0, reason: 'sieć tokena nieobsługiwana' };
    if (!target.session && !this.canPublishWithoutBot(platform)) return { wallets: 0, reason: 'bez sesji nie publikuje — wymaga pozycji, a bot kupuje tylko w sesji' };
    const wallets = this.eligibleWallets(platform, target).length;
    if (!cfg.enabled) return { wallets, reason: 'wyłączona' };
    if (wallets === 0) return { wallets, reason: `brak kont (${CALLOUT_TIER_LABEL[cfg.tiers]})${target.session ? ' w portfelach tej sesji' : ''}` };
    return { wallets, reason: null };
  }

  /** Platformy, które teraz mogą publikować (włączone, obsługują sieć, mają dozwolone konta, bez sesji — umieją kupić same). */
  private activePlatforms(target: AutoTarget): AutoPlatform[] {
    return AUTO_PLATFORMS.filter(
      (p) => this.cfg.platforms[p].enabled && this.d.drivers[p].supports(target.chain) && (target.session || this.canPublishWithoutBot(p)) && this.eligibleWallets(p, target).length > 0,
    );
  }

  /**
   * Planowanie, co 2 s: każda platforma osobno. Pierwsza publikacja po starcie sesji po 10–30 s, kolejne co 60/N s
   * (losowo ±35%), do `maxParallel` naraz — gdy wszystkie miejsca zajęte, termin czeka na wolne.
   */
  tick(): void {
    const target = this.target();
    const now = this.now();
    // ceny zbieramy także przy wyłączonych calloutach — włączenie w trakcie zjazdu ceny od razu trafia na wstrzymanie
    if (target && DROP_GUARD_ON) this.sampleDropGuard(target, now);
    if (!this.cfg.enabled || !target) {
      for (const r of Object.values(this.runs)) r.nextAt = null;
      return;
    }
    // hamulec spadku (pump.fun, GMGN): nowe callouty tych platform nie startują (trwające kończą się normalnie);
    // po wznowieniu terminy liczą się od nowa. FOMO publikuje dalej
    const braked = DROP_GUARD_ON && isPaused(this.drop, this.cfg.dropGuard, target.key);
    const active = new Set(this.activePlatforms(target));
    for (const p of AUTO_PLATFORMS) {
      const r = this.runs[p];
      if (!active.has(p) || (braked && DROP_GUARD_PLATFORMS.has(p))) {
        r.nextAt = null;
        continue;
      }
      if (r.nextAt === null) {
        const first = r.firstFor !== target.key;
        r.nextAt = now + (first ? FIRST_ROUND_MIN_MS + this.rand() * (FIRST_ROUND_MAX_MS - FIRST_ROUND_MIN_MS) : this.interval());
        continue;
      }
      if (now < r.nextAt || r.inFlight >= this.cfg.maxParallel) continue;
      r.firstFor = target.key;
      r.nextAt = now + this.interval();
      void this.launch(p, target);
    }
  }

  /** Próbka ceny celu dla hamulca spadku (co DROP_GUARD_SAMPLE_MS, w tle — tick nie czeka na odpowiedź). */
  private sampleDropGuard(target: AutoTarget, now: number): void {
    if (!this.d.priceUsd || this.dropFetching || now - this.dropSampleAt < DROP_GUARD_SAMPLE_MS) return;
    this.dropFetching = true;
    this.dropSampleAt = now;
    void this.d
      .priceUsd(target)
      .catch(() => null)
      .then((price) => {
        if (price !== null) this.applyPrice(target.key, this.now(), price);
      })
      .finally(() => {
        this.dropFetching = false;
      });
  }

  /** Nowa cena → hamulec; zmiana stanu trafia do dziennika i od razu do meta. */
  private applyPrice(key: string, at: number, price: number): void {
    const change = observePrice(this.drop, this.cfg.dropGuard, key, at, price);
    if (change) {
      this.record({ at, platform: 'Hamulec', account: null, status: 'skipped', message: change.text });
      // wstrzymanie: terminy znikają od razu (panel); wznowienie: liczą się od nowa przy następnym tiku
      for (const p of DROP_GUARD_PLATFORMS) this.runs[p].nextAt = null;
    }
    if (change || at - this.dropSaveAt >= DROP_GUARD_SAVE_MS) this.saveDropGuard(at);
  }

  private saveDropGuard(at: number): void {
    this.dropSaveAt = at;
    try {
      this.d.setMeta(DROP_GUARD_KEY, JSON.stringify(this.drop));
    } catch (err) {
      logger.warn({ err }, 'auto-callout: nie zapisałem stanu hamulca spadku');
    }
  }

  /** Odstęp między publikacjami na jednej platformie: 60/N s, losowo ±35%. */
  private interval(): number {
    return (60_000 / this.cfg.perMinute) * (0.65 + this.rand() * 0.7);
  }

  /** Jedna publikacja na platformie (w tle względem harmonogramu); wynik trafia do dziennika. */
  private async launch(platform: AutoPlatform, target: AutoTarget): Promise<void> {
    const r = this.runs[platform];
    r.inFlight++;
    try {
      const item = await this.publishOn(platform, target).catch(
        (err): AutoHistoryItem => ({ at: this.now(), platform: PLATFORM_LABEL[platform], account: null, status: 'partial', message: err instanceof Error ? err.message : String(err) }),
      );
      this.record(item);
    } finally {
      r.inFlight--;
    }
  }

  /** Jednorazowo: po jednej publikacji na każdej platformie, równolegle (testy i ręczne wywołanie). */
  async runRound(): Promise<void> {
    const target = this.target();
    if (!this.cfg.enabled || !target) return;
    await Promise.all(this.activePlatforms(target).map((p) => this.launch(p, target)));
  }

  private saveHistory(): void {
    try {
      this.d.setMeta(HISTORY_KEY, JSON.stringify(this.history));
    } catch (err) {
      logger.warn({ err }, 'auto-callout: nie zapisałem dziennika');
    }
  }

  private record(item: AutoHistoryItem): void {
    this.history = [item, ...this.history].slice(0, HISTORY_MAX);
    this.saveHistory();
    const log = item.status === 'ready' ? logger.info.bind(logger) : logger.warn.bind(logger);
    log({ platform: item.platform, account: item.account, status: item.status }, `auto-callout: ${item.message}`);
  }

  /** FOMO w trybie „managed” (pozycje trzymane dłużej, księga fomoPositions) */
  managedFomo(): boolean {
    return this.cfg.platforms.fomo.holdMode === 'managed' && !!this.d.fomoBook;
  }

  /**
   * Kolejka FOMO w trybie „managed”: konto publikuje ponownie dopiero, gdy kolejka przejdzie przez pozostałe konta —
   * publikować mogą tylko konta z najmniejszą liczbą Thesis na tym tokenie. Konta, które ostatnio próbowały i nie
   * opublikowały (brak środków, wylogowane), wstrzymują kolejkę najwyżej 15 min. Konta w trakcie wyjścia z pozycji odpadają.
   */
  private fomoQueue(order: AutoWallet[], target: AutoTarget, tried: Map<number, number>): AutoWallet[] {
    const book = this.d.fomoBook!;
    const tok = target.tokenAddress;
    const pub = this.lastPublished.fomo ?? {};
    const now = this.now();
    const failing = (w: AutoWallet) => (tried.get(w.id) ?? 0) > (pub[w.id] ?? 0) && now - (tried.get(w.id) ?? 0) < 15 * 60_000;
    const pool = order.filter((w) => !book.busy(w.id));
    if (pool.length === 0) return [];
    const healthy = pool.filter((w) => !failing(w));
    const min = Math.min(...(healthy.length ? healthy : pool).map((w) => book.roundOf(tok, w.id)));
    return pool.filter((w) => book.roundOf(tok, w.id) <= min).sort((a, b) => Number(failing(a)) - Number(failing(b)));
  }

  async publishOn(platform: AutoPlatform, on: AutoTarget | SessionRecord): Promise<AutoHistoryItem> {
    const target = 'key' in on ? on : this.sessionTarget(on);
    const session = target.session;
    const label = PLATFORM_LABEL[platform];
    const item = (account: string | null, status: AutoHistoryItem['status'], message: string): AutoHistoryItem => ({ at: this.now(), platform: label, account, status, message });

    if (!session && !this.canPublishWithoutBot(platform)) return item(null, 'skipped', `${label} bez sesji nie publikuje — wymaga pozycji w tokenie, a bot kupuje tylko w sesji`);
    const symbol = target.symbol;
    const texts = this.d.templates().map((b) => fillTemplate(b, symbol)).filter((t): t is string => !!t);
    if (texts.length === 0) return item(null, 'skipped', 'brak szablonów tekstu (Callout → Szablony)');
    const text = this.nextText(texts);

    const candidates = await this.loggedInWallets(platform, target);
    if (candidates.length === 0) {
      const why = await this.d.noAccountsReason?.(platform, target).catch(() => null);
      return item(null, 'skipped', why ?? `brak zalogowanych kont ${label} (Callout → zaloguj konta)`);
    }

    // minimum platformy (pump.fun: pozycja ≥ $1) — zakup pod callout od razu na tyle, żeby strona nie musiała sama
    // dokupywać (jej zakup przez stronę bywa wolny i niepewny: „kliknąłem zakup, ale pozycja się nie pojawiła”)
    const min = this.d.drivers[platform].minPositionUsd?.(this.cfg) ?? 0;
    const buyMin = Math.max(min, this.d.drivers[platform].positionBuyUsd?.(this.cfg) ?? 0);
    const needsBuy = (v: number | null) => v === 0 || (v !== null && v < min);
    // losowa kolejność; konta z pozycją poniżej minimum na końcu (dokupienie częściej odrzuci limit pozycji na portfel).
    // Konto, które potrzebuje zakupu, dostaje go — gdy ryzyko odmówi (np. za małe saldo), próbujemy następne
    const shuffled = shuffle(candidates, () => this.rand());
    const small = (w: AutoWallet) => {
      const v = this.d.positionValueUsd(w.id);
      return v !== null && v > 0 && v < min;
    };
    // najpierw konta, które w tej sesji jeszcze nie publikowały na tej platformie (wśród nich — najdawniej próbowane);
    // potem użyte — od najdawniej użytego (pump.fun: aktualizacja istniejącego calloutu). Konta z `duplicate` (callout
    // jest, aktualizacji brak) odpadają do końca sesji
    const driver = this.d.drivers[platform];
    const used = this.usedOn(target, platform);
    const blocked = this.blockedOn(target, platform);
    const tried = this.lastTriedOn(platform);
    const pub = this.lastPublished[platform] ?? {};
    // najpierw konta najdawniej aktywne: ostatnia publikacja ALBO ostatnia próba (także nieudana) — wcześniej nieudane
    // konta zostawały na początku kolejki, zjadały próby rundy, a publikowało w kółko to samo działające konto
    // (10.12, pump.fun: TheRapist69 3 z 6 calloutów)
    const lastActive = (w: AutoWallet) => Math.max(pub[w.id] ?? 0, tried.get(w.id) ?? 0);
    const byTried = (a: AutoWallet, b: AutoWallet) => lastActive(a) - lastActive(b);
    const pool = shuffled.filter((w) => !blocked.has(w.id));
    // „użyte” = opublikowało na TYM tokenie: w tej sesji (pamięć) albo kiedykolwiek wcześniej (meta, po restarcie też).
    // Najpierw cała pula kont bez calloutu na tym tokenie; aktualizacje dopiero, gdy jej zabraknie — od konta, którego
    // callout na tym tokenie jest najstarszy
    const postedTok = this.postedOnToken[platform]?.[target.tokenAddress.toLowerCase()] ?? {};
    const isUsed = (w: AutoWallet) => used.has(w.id) || postedTok[w.id] !== undefined;
    const byPosted = (a: AutoWallet, b: AutoWallet) => (postedTok[a.id] ?? 0) - (postedTok[b.id] ?? 0) || byTried(a, b);
    const fresh = pool.filter((w) => !isUsed(w)).sort(byTried);
    const again = pool.filter(isUsed).sort(byPosted);
    const bySize = (list: AutoWallet[]) => [...list.filter((w) => !small(w)), ...list.filter(small)];
    let order = [...bySize(fresh), ...bySize(again)];
    const managed = platform === 'fomo' && this.managedFomo();
    if (managed) order = this.fomoQueue(order, target, tried);
    if (order.length === 0) {
      if (managed) return item(null, 'skipped', 'FOMO: żadne konto nie może teraz publikować (kolejka czeka na pozostałe konta albo trwa wyjście z pozycji)');
      return item(null, 'skipped', `wszystkie zalogowane konta ${label} mają już aktywny callout na tym tokenie, a aktualizacja nie była dostępna`);
    }
    const notes: string[] = [];
    let attempts = 0;
    for (const wallet of order) {
      if (attempts >= MAX_PUBLISH_ATTEMPTS) break;
      // konto zajęte przez równoległą publikację (sprawdzenie i rezerwacja bez await pomiędzy — bez wyścigu)
      if (this.reserved.has(wallet.id) || this.d.isHeld(wallet.id)) continue;
      this.reserved.add(wallet.id);
      tried.set(wallet.id, this.now());
      // blokada sprzedaży od razu po wylosowaniu — pozycja musi przetrwać zakup, odliczanie i samą publikację.
      // Bez sesji (wklejony CA) bot nie handluje: nie ma czego blokować, a pozycję kupuje strona platformy
      const release = session ? this.d.hold(wallet.id) : () => {};
      const renew = session ? setInterval(() => this.d.hold(wallet.id), HOLD_RENEW_MS) : null;
      // platformBuys = pozycji nie sprawdzamy przed publikacją (bez sesji, platforma kupuje sama albo jej nie wymaga)
      let platformBuys = !session || driver.needsPosition === false || driver.botBuys?.(target.chain) === false;
      let before: bigint | null = null;
      let funding: PlatformFunding | null = null;
      let published: AutoHistoryItem | null = null;
      try {
        // sprzedaż już się wykonuje (np. stop loss sekundę wcześniej) — blokada jej nie zatrzyma, bierzemy inne konto
        if (session && this.d.isSellingNow?.(wallet.id)) {
          notes.push(`${wallet.label}: pozycja właśnie się sprzedaje`);
          continue;
        }
        if (!platformBuys && session && (needsBuy(this.d.positionValueUsd(wallet.id)) || !this.d.openPositionWalletIds(session.id).has(wallet.id))) {
          const opened = await this.openPosition(wallet, session, buyMin);
          if (opened.refused) {
            // FOMO kupuje przy publikacji samo (za USDC z konta, bot zwykle nie ma tam SOL) — publikujemy i tak
            if (!driver.selfBuys) {
              notes.push(`${wallet.label}: ${opened.reason}`);
              continue;
            }
            platformBuys = true;
          } else if (opened.reason) return item(wallet.label, 'no_position', `nie udało się otworzyć pozycji pod callout: ${opened.reason}`);
        }
        attempts++;
        // tryb „managed”: konto ma pozycję — gdy jest widoczna (≥ próg), Thesis bez zakupu i bez mostu; poniżej progu
        // „reopen” sprzedaje ją najpierw, „topup” zostawia dokupienie stronie fomo
        let skipFunding = false;
        if (managed && this.d.fomoBook) {
          const pos = this.d.fomoBook.get(wallet.id);
          if (pos && pos.token.toLowerCase() === target.tokenAddress.toLowerCase()) {
            const v = this.d.fomoBook.valueUsd(pos);
            if (v !== null && v >= FOMO_MIN_VISIBLE_USD + 0.5) skipFunding = true;
            else if (this.cfg.platforms.fomo.belowMin === 'reopen') {
              const c = await this.d.fomoBook.closeNow(wallet.id, `ponowne otwarcie (pozycja ${v === null ? 'bez wyceny' : `$${v.toFixed(2)}`} poniżej progu widoczności)`);
              if (!c) {
                notes.push(`${wallet.label}: nie sprzedałem starej pozycji przed ponownym otwarciem`);
                continue;
              }
            }
          }
        }
        // tokeny kupione przy publikacji przez stronę platformy sprzedamy po calloucie — saldo przed publikacją
        if (platformBuys && this.d.platformSell) before = await platformBalance(this.d.platformSell, wallet.id, target.tokenAddress, target.chain);
        // strona kupi tylko, gdy konto nie ma tokena — wtedy przygotowujemy jej środki (FOMO: USDC z SOL konta)
        // FOMO nie widzi tokenów leżących na portfelu (resztki po handlu) jako pozycji i i tak każe kupić — środki
        // przygotowujemy zawsze (fundBuy sam nic nie robi, gdy cash wystarcza); 10.12: Arnoldigoati z 7870 XANAI na
        // portfelu nie dostał USDC i FOMO odmówiło zakupu przy $1,79 cash
        if (platformBuys && !skipFunding && driver.fundPlatformBuy && (platform === 'fomo' || driver.fundWhenHolding || !(before !== null && before > 0n))) {
          funding = await driver.fundPlatformBuy(wallet.id, target, this.cfg, before).catch((err): PlatformFunding => ({ note: ` Nie przygotowałem środków na zakup: ${err instanceof Error ? err.message : String(err)}.`, restore: async () => '' }));
        }
        let r = await this.publishFrom(platform, target, wallet, text, item, !platformBuys, !!funding?.prefunded);
        // niewydane USDC z przygotowania wraca na SOL po każdej próbie (auto nie dokańcza calloutów ręcznie); pozycja
        // kupiona przez bota (pump.fun z BNB) — sprzedana od razu, gdy callout nie wyszedł (po `ready` sprzedaje
        // sellAfterCallout, czekając na przyrost salda jak po zakupie strony)
        if (funding) {
          const back = await funding.restore(r.status);
          r = { ...r, message: `${r.message}${funding.note}${back}`, ...(funding.prefunded ? { bought: true } : {}) };
          funding = null;
        }
        this.trackBuy(r, target);
        try {
          this.d.recordEvent?.({ sessionId: target.session?.id ?? null, platform: r.platform, account: r.account, chain: target.chain, tokenAddress: target.tokenAddress, status: r.status });
        } catch (err) {
          logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'callout: zapis publikacji nieudany');
        }
        if (MARK_USED.has(r.status)) {
          used.set(wallet.id, this.now());
          if (r.status !== 'duplicate') {
            (this.lastPublished[platform] ??= {})[wallet.id] = this.now();
            this.d.setMeta(LAST_PUBLISHED_KEY, JSON.stringify(this.lastPublished));
          }
          this.markPostedOnToken(platform, target, wallet.id);
        } else if (r.liveCallout) {
          // aktualizacja nie wyszła, ale callout na tym tokenie konto MA — kolejka: na koniec, za kontami bez calloutu
          this.markPostedOnToken(platform, target, wallet.id);
        }
        if (r.status === 'duplicate') blocked.add(wallet.id);
        // pozycja zamknęła się w czasie odliczania, konto nie ma środków na platformie (FOMO: USDC), jest wylogowane albo
        // ma już aktywny callout na tym tokenie — kolejne konto zamiast poddawać się w tej rundzie (sesja 52: FOMO
        // z 1,83 USD przy zakupie za 2 USD kończyło rundę; sesja 54: pump.fun „already have a live callout”)
        if (RETRY_OTHER_ACCOUNT.has(r.status) && attempts < MAX_PUBLISH_ATTEMPTS) {
          notes.push(`${wallet.label}: ${r.message}`);
          continue;
        }
        published = r;
      } finally {
        if (renew) clearInterval(renew);
        release();
        this.reserved.delete(wallet.id);
        if (funding) void funding.restore();
      }
      if (!published) continue;
      // tryb „managed”: pozycja zostaje w księdze (wyjście: stop-loss / trailing / czas / zmiana tokena)
      if (managed && this.d.fomoBook && (published.status === 'ready' || published.status === 'unconfirmed' || published.bought)) {
        const m = /Kupiłem pozycję za \$(\d+(?:\.\d+)?)/.exec(published.message);
        const p = await this.d.fomoBook.onPublished(wallet, target.chain, target.tokenAddress, published.bought && m ? Number(m[1]) : 0);
        const v = this.d.fomoBook.valueUsd(p);
        const until = new Date(p.sellAt).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
        return { ...published, message: `${published.message} Trzymam pozycję (Thesis nr ${p.theses}${p.topUps ? `, dokupień ${p.topUps}` : ''}${v !== null ? `, wartość ok. $${v.toFixed(2)}` : ''}), wyjście najpóźniej o ${until}.` };
      }
      // FOMO: pozycja zostaje (na stałe albo na `holdSeconds`), żeby thesis był widoczny na FOMO i w feedzie GMGN
      if (published.status === 'ready' && platform === 'fomo' && !published.soldOnPage && this.cfg.platforms.fomo.holdMode !== 'sell') {
        const fomo = this.cfg.platforms.fomo;
        if (fomo.holdMode === 'hold') return { ...published, message: `${published.message} Pozycję trzymam (ustawienie „trzymaj zawsze”).` };
        const sec = fomo.holdSeconds;
        const held = { ...published, message: `${published.message} Trzymam pozycję ${sec} s, potem sprzedam.` };
        const timer = setTimeout(() => {
          void this.sellAfterHold(held, wallet, target, platformBuys, before)
            .then((done) => {
              const note = done.message.slice(held.message.length);
              if (note) {
                this.history = this.history.map((h) => (h.at === held.at && h.account === held.account && h.platform === held.platform ? { ...h, message: `${h.message}${note}` } : h));
                this.saveHistory();
              }
              logger.info({ account: wallet.label, note: note.trim() }, `FOMO: sprzedaż po ${sec} s trzymania`);
            })
            .catch((err) => logger.warn({ account: wallet.label, err: err instanceof Error ? err.message : String(err) }, 'FOMO: sprzedaż po czasie trzymania nieudana'));
        }, sec * 1000);
        timer.unref?.();
        return held;
      }
      // callout widać na stronie → sprzedaż pozycji spod niego (po zwolnieniu blokady sprzedaży)
      return published.status === 'ready' ? this.sellAfterCallout(published, wallet, target, platformBuys, before) : published;
    }
    return item(null, 'skipped', `żadne konto ${label} nie mogło opublikować (${summarize(notes) || 'wszystkie zajęte przez trwające publikacje'})`);
  }

  /**
   * Po potwierdzonym calloucie: pozycja bota w sesji — zlecenie sprzedaży w kolejce (bez czekania na wykonanie, żeby
   * harmonogram platformy nie stał); tokeny kupione przez stronę platformy — sprzedaż przyrostu salda (najwyżej
   * `PLATFORM_SELL_TIMEOUT_MS` czekania). Wynik dopisujemy do wpisu w dzienniku.
   */
  /**
   * Sprzedaż po czasie trzymania (FOMO „timed”): z włączonym „sprzedawaj na stronie” najpierw Sell → 100% na stronie
   * fomo (pieniądze do „cash”, bez mostu przed kolejnym calloutem; działa też tam, gdzie router na łańcuchu odmawia —
   * 10.12 inthetrenches2 „Execution reverted”). Gdy na stronie się nie uda — sprzedaż na łańcuchu jak dotąd.
   */
  private async sellAfterHold(r: AutoHistoryItem, wallet: AutoWallet, target: AutoTarget, platformBuys: boolean, before: bigint | null): Promise<AutoHistoryItem> {
    const driver = this.d.drivers.fomo;
    // WYŁĄCZONE (10.12, 18:54→20:30): sprzedaż na stronie fomo oznacza Thesis jako „Closed” i feed GMGN przestaje go
    // pokazywać (po przejściu na nią z sprzedaży na łańcuchu callouty FOMO zniknęły z GMGN). Po czasie trzymania
    // sprzedajemy zawsze na łańcuchu — FOMO nie zamyka wtedy Thesis. Kod zostaje na wypadek, gdyby GMGN to zmienił.
    const PAGE_SELL_AFTER_HOLD = false;
    if (PAGE_SELL_AFTER_HOLD && this.cfg.platforms.fomo.sellOnPage && driver.sellOnPage) {
      const page = await driver.sellOnPage(wallet.address, target).catch((err): CalloutOpenResult => ({ status: 'partial', message: err instanceof Error ? err.message : String(err) }));
      if (page.soldOnPage) {
        let note = ` ${page.message}`;
        const buy = /Kupiłem pozycję za \$(\d+(?:\.\d+)?)/.exec(r.message);
        const got = /wróciło ok\. \$(-?\d+(?:\.\d+)?)/.exec(page.message);
        if (got) this.trackVolume(r, target, 'sell', Number(got[1]));
        if (buy && got) {
          const buyUsd = Number(buy[1]);
          const proceedsUsd = Number(got[1]);
          const resultUsd = proceedsUsd - buyUsd;
          note += ` Wynik calloutu: ${resultUsd < 0 ? '−' : '+'}$${Math.abs(resultUsd).toFixed(2)}.`;
          logger.info({ platform: r.platform, account: r.account, buyUsd, proceedsUsd, resultUsd: Math.round(resultUsd * 100) / 100, via: 'page' }, 'callout: koszt');
        }
        return { ...r, message: `${r.message}${note}` };
      }
      const chain = await this.sellAfterCallout({ ...r, message: `${r.message} Sprzedaż na stronie fomo nie wyszła (${page.message}) — sprzedaję na łańcuchu.` }, wallet, target, platformBuys, before);
      return chain;
    }
    return this.sellAfterCallout(r, wallet, target, platformBuys, before);
  }

  /** zakup pod callout poza księgą sesji (komunikat strony / bota) → wolumen */
  private trackBuy(r: AutoHistoryItem, target: AutoTarget): void {
    const m = /Kupiłem pozycję za \$(\d+(?:\.\d+)?)|pozycję pod callout za ok\. (\d+(?:\.\d+)?)/.exec(r.message);
    const usd = m ? Number(m[1] ?? m[2]) : 0;
    if (usd > 0) this.trackVolume(r, target, 'buy', usd);
  }

  private trackVolume(r: AutoHistoryItem, target: AutoTarget, side: 'buy' | 'sell', usd: number): void {
    if (!(usd > 0) || !this.d.recordVolume) return;
    try {
      this.d.recordVolume({ sessionId: target.session?.id ?? null, platform: r.platform, account: r.account, chain: target.chain, tokenAddress: target.tokenAddress, side, usd });
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'callout: zapis wolumenu nieudany');
    }
  }

  private async sellAfterCallout(r: AutoHistoryItem, wallet: AutoWallet, target: AutoTarget, platformBuys: boolean, before: bigint | null): Promise<AutoHistoryItem> {
    let note = '';
    if (target.session && !platformBuys && this.d.sellPositions) {
      try {
        const ids = this.d.sellPositions(wallet.id);
        if (ids.length) note += ` Pozycja poszła do sprzedaży (zlecenie ${ids.map((id) => `#${id}`).join(', ')}).`;
      } catch (err) {
        note += ` Nie sprzedałem pozycji: ${err instanceof Error ? err.message : String(err)}.`;
      }
    }
    // FOMO sprzedało już pozycję na stronie (pieniądze w „cash”) — nic do sprzedania na łańcuchu
    if (before !== null && this.d.platformSell && !r.soldOnPage) {
      const sold = await withDeadline(sellPlatformBuy(this.d.platformSell, wallet.id, target.tokenAddress, target.chain, before, !!r.bought), PLATFORM_SELL_TIMEOUT_MS, () => ' Sprzedaż tokenów spod calloutu jeszcze trwa.');
      note += sold;
      const back = /wróciło ok\. \$(-?\d+(?:\.\d+)?)/.exec(sold);
      if (back) this.trackVolume(r, target, 'sell', Number(back[1]));
    }
    // koszt calloutu: zakup (z komunikatu strony) minus to, co wróciło ze sprzedaży
    const buy = /Kupiłem pozycję za \$(\d+(?:\.\d+)?)|pozycję pod callout za ok\. (\d+(?:\.\d+)?)/.exec(r.message);
    const got = /wróciło ok\. \$(-?\d+(?:\.\d+)?)/.exec(note);
    if (buy && got) {
      const buyUsd = Number(buy[1] ?? buy[2]);
      const proceedsUsd = Number(got[1]);
      const resultUsd = proceedsUsd - buyUsd;
      note += ` Wynik calloutu: ${resultUsd < 0 ? '−' : '+'}$${Math.abs(resultUsd).toFixed(2)}.`;
      logger.info({ platform: r.platform, account: r.account, buyUsd, proceedsUsd, resultUsd: Math.round(resultUsd * 100) / 100 }, 'callout: koszt');
    }
    return note ? { ...r, message: `${r.message}${note}` } : r;
  }

  /** Odliczanie i publikacja z portfela, który ma już pozycję (sprzedaż zablokowana przez wywołującego). */
  private async publishFrom(
    platform: AutoPlatform,
    target: AutoTarget,
    wallet: AutoWallet,
    text: string,
    item: (account: string | null, status: AutoHistoryItem['status'], message: string) => AutoHistoryItem,
    requirePosition = true,
    prefunded = false,
  ): Promise<AutoHistoryItem> {
    await this.sleep(PUBLISH_DELAY_MIN_MS + this.rand() * (PUBLISH_DELAY_MAX_MS - PUBLISH_DELAY_MIN_MS));
    // ten sam token = ten sam cel: start sesji na TYM SAMYM tokenie (wklejony CA → sesja) nie przerywa publikacji
    // (10.12 17:29: giovanni45 — most zrobiony, publikacja przerwana „token zmienił się”, choć token był ten sam)
    const now = this.target();
    if (!now || now.chain !== target.chain || now.tokenAddress.toLowerCase() !== target.tokenAddress.toLowerCase()) {
      return item(wallet.label, 'skipped', target.session ? 'sesja zatrzymana przed publikacją' : 'token do calloutów zmienił się przed publikacją');
    }
    // zlecenie sprzedaży mogło już trwać w chwili wylosowania — wtedy pozycji już nie ma
    if (requirePosition && target.session && !this.d.openPositionWalletIds(target.session.id).has(wallet.id)) return item(wallet.label, 'no_position', 'pozycja zamknęła się przed publikacją');
    // pump.fun na tokenie z BNB: strona sama kupuje (wymiana międzyłańcuchowa SOL → BNB, do 60 s) i czeka, aż pump.fun
    // zobaczy pozycję — 120 s nie wystarczało i wynik przepadał („publikacja trwała ponad 120 s”)
    // FOMO ze sprzedażą na stronie: zakup + Thesis + sprzedaż (do ~1,5 min więcej) — ten sam dłuższy limit
    const longer = (platform === 'pumpfun' && target.chain !== 'solana') || (platform === 'fomo' && this.cfg.platforms.fomo.sellOnPage);
    const limit = this.d.publishTimeoutMs ?? (longer ? PUMP_EVM_PUBLISH_TIMEOUT_MS : PUBLISH_TIMEOUT_MS);
    const r = await withDeadline(this.d.drivers[platform].publish(wallet.address, target, text, this.cfg, prefunded ? { prefunded } : undefined), limit, () => ({
      status: 'partial' as const,
      message: `publikacja trwała ponad ${Math.round(limit / 1000)} s — przestałem czekać i odblokowałem sprzedaż z portfela`,
    }));
    if (r.status === 'ready') this.lastText[platform] = text;
    const it = item(wallet.label, r.status, r.message);
    return { ...it, ...(r.bought ? { bought: true } : {}), ...(r.soldOnPage ? { soldOnPage: true } : {}), ...(r.liveCallout ? { liveCallout: true } : {}) };
  }

  /** Zalogowane konta platformy, których nie blokuje teraz inny callout. */
  private async loggedInWallets(platform: AutoPlatform, target: AutoTarget): Promise<AutoWallet[]> {
    const free = this.eligibleWallets(platform, target).filter((w) => !this.d.isHeld(w.id) && !this.reserved.has(w.id));
    if (free.length === 0) return [];
    const logged = await this.d.drivers[platform].loggedIn(free.map((w) => w.address));
    return free.filter((w) => logged.has(w.address));
  }

  /**
   * Zakup pod callout i czekanie na pozycję. `refused` — ryzyko odmówiło od razu (można spróbować inne konto);
   * `reason` bez `refused` — zlecenie przyjęte, ale się nie wykonało (nie próbujemy dalej, żeby nie kupować seriami).
   */
  private async openPosition(wallet: AutoWallet, session: SessionRecord, minUsd: number): Promise<{ refused?: boolean; reason: string | null }> {
    let orderId: number | null = null;
    // chwilowa blokada (saldo któregoś portfela właśnie się odświeża po transakcji) — czekamy i ponawiamy; wcześniej
    // runda kończyła się od razu odmową „saldo portfeli nieznane”, choć sekundę później zakup by przeszedł
    for (let attempt = 0; orderId === null; attempt++) {
      try {
        orderId = this.d.buyFor(wallet.id, minUsd).orderId;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const blocker = this.d.buyBlocked?.() ?? null;
        const current = this.d.activeSession();
        const running = !!current && current.id === session.id && current.status === 'running';
        if (!blocker || !running || attempt >= BUY_RETRY_WINDOW_MS / BUY_RETRY_MS) {
          return { refused: true, reason: blocker && running ? `${reason} (czekałem ${BUY_RETRY_WINDOW_MS / 1000} s)` : reason };
        }
        await this.sleep(BUY_RETRY_MS);
      }
    }
    const end = this.now() + OPEN_POSITION_TIMEOUT_MS;
    for (;;) {
      const o = this.d.orderStatus(orderId);
      if (o?.status === 'filled') {
        return this.d.openPositionWalletIds(session.id).has(wallet.id) ? { reason: null } : { reason: 'zakup wykonany, ale pozycji już nie ma' };
      }
      if (!o || o.status === 'failed' || o.status === 'cancelled') return { reason: `zlecenie #${orderId}: ${o?.error ?? o?.status ?? 'zniknęło'}` };
      if (this.now() >= end) return { reason: `zlecenie #${orderId} nie wykonało się w ${OPEN_POSITION_TIMEOUT_MS / 60_000} min` };
      await this.sleep(ORDER_POLL_MS);
    }
  }
}

/** Wynik obietnicy albo — po `ms` — wartość zastępcza (obietnica toczy się dalej, ale już na nią nie czekamy). */
function withDeadline<T>(p: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => resolve(fallback()), ms);
    t.unref?.();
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

/** Powody odmowy do dziennika: najwyżej 3, bez powtórzeń, z liczbą pozostałych. */
function summarize(notes: string[]): string {
  const uniq = [...new Set(notes)];
  return uniq.slice(0, 3).join('; ') + (uniq.length > 3 ? `; i ${uniq.length - 3} więcej` : '');
}

function shuffle<T>(list: T[], rand: () => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

function loadConfig(raw: string | null): AutoConfig {
  try {
    const r = autoConfigSchema.safeParse(raw ? JSON.parse(raw) : {});
    if (r.success) return r.data;
  } catch {}
  return autoConfigSchema.parse({});
}

/** Płytkie scalenie z zachowaniem ustawień platform, których zmiana nie dotyczy. */
function mergeConfig(cur: AutoConfig, patch: unknown): unknown {
  if (!patch || typeof patch !== 'object') return cur;
  const p = patch as Partial<AutoConfig> & { platforms?: Record<string, object> };
  const platforms = { ...cur.platforms } as Record<string, object>;
  for (const [k, v] of Object.entries(p.platforms ?? {})) platforms[k] = { ...(platforms[k] ?? {}), ...v };
  const dropGuard = p.dropGuard && typeof p.dropGuard === 'object' ? { ...cur.dropGuard, ...p.dropGuard } : cur.dropGuard;
  return { ...cur, ...p, platforms, dropGuard };
}

/**
 * Ręczny callout: te same reguły platformy co auto-callouty — czy portfel tego poziomu może publikować (null = tak,
 * inaczej powód) i za ile kupić pozycję (minimum, które wystarcza, i kwota zakupu z zakresu).
 */
export function manualCalloutRule(cfg: AutoConfig, platform: AutoPlatform, tier: 'standard' | 'premium'): { refused: string | null; minUsd: number; buyUsd: number } {
  const p = cfg.platforms[platform];
  const refused = tierAllowed(p.tiers, tier) ? null : `Na ${PLATFORM_LABEL[platform]} callouty publikują ${CALLOUT_TIER_LABEL[p.tiers]} portfele (Callout → Auto-callouty → Platformy) — ten portfel jest ${tier === 'premium' ? 'premium' : 'zwykły'}.`;
  if (platform === 'pumpfun') return { refused, minUsd: 1, buyUsd: cfg.platforms.pumpfun.buyUsd };
  const range = platform === 'gmgn' ? cfg.platforms.gmgn : cfg.platforms.fomo;
  return { refused, minUsd: range.buyMinUsd, buyUsd: pickRangeUsd(range) };
}

/** Sieć sesji → sieć w adresach GMGN (null = nieobsługiwana). */
export function gmgnChainFor(chain: string): 'sol' | 'bsc' | 'eth' | 'base' | null {
  return ({ solana: 'sol', bsc: 'bsc', ethereum: 'eth', base: 'base' } as const)[chain as 'solana'] ?? null;
}

/** Sieć sesji → sieć w adresach FOMO (null = nieobsługiwana). */
export function fomoChainFor(chain: string): 'solana' | 'bnb' | 'base' | 'ethereum' | null {
  return ({ solana: 'solana', bsc: 'bnb', base: 'base', ethereum: 'ethereum' } as const)[chain as 'solana'] ?? null;
}

export function registerCalloutAutoRoutes(app: FastifyInstance, auto: CalloutAutoPublisher): void {
  app.get('/api/callout/auto', async () => auto.status());
  app.put('/api/callout/auto', async (req) => auto.setConfig(req.body ?? {}));
  // CA do calloutów bez sesji: adres albo link (pump.fun, GMGN, DexScreener)
  app.put('/api/callout/auto/token', async (req) => {
    const body = (req.body ?? {}) as { input?: unknown };
    if (typeof body.input !== 'string' || !body.input.trim()) throw new UserError('Wklej adres tokena (CA) albo link');
    return auto.setToken(body.input.slice(0, 500));
  });
  app.delete('/api/callout/auto/token', async () => auto.clearToken());
}
