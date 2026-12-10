import fs from 'node:fs';
import path from 'node:path';
import type { Browser, ElementHandle, Page } from 'puppeteer';
import puppeteer from 'puppeteer-extra';
import { UserError } from '../core/util.ts';
import { hideBrowserFromTaskbar } from './hiddenWindow.ts';
// Import tego modułu rejestruje też plugin Stealth na wspólnej instancji puppeteer-extra (nie rejestrujemy go drugi raz).
import {
  DEFAULT_HEADLESS,
  NO_SANDBOX,
  browserAlive,
  confirmLogout,
  LOGOUT_CONFIRM_DELAY_MS,
  SYSTEM_CHROME,
  clickButtonWithText,
  hasLoginMarker,
  leadSentence,
  reconnectRunningChrome,
  readLoginMarker,
  firstCheckAt,
  nextCheckDelay,
  ALWAYS_ON,
  LEAN_CHROME_ARGS,
  loginWindowArgs,
  hiddenWindowDisplay,
  BACKGROUND_CHECK_CLOSE_MS,
  type BrowserLifecycle,
  sleep,
  withStartSlot,
  writeLoginMarker,
  type CalloutBrowserMode,
  type CalloutOpenResult,
  PUBLISH_LOGIN_WAIT_MS,
  saveCalloutDebug,
  type CalloutRunOpts,
  STATUS_TIMEOUT_MS,
  withTimeout,
} from './pumpCalloutBrowser.ts';

// Wspólny mechanizm calloutów na stronach z logowaniem przez człowieka (GMGN, FOMO), taki sam jak dla pump.fun:
//  - każde konto (portfel) ma osobny profil Chrome,
//  - „Zaloguj” otwiera WIDOCZNE okno, w którym człowiek loguje się ręcznie (bot nie zna i nie wpisuje haseł),
//  - gdy poll z panelu zobaczy zalogowanie, okno jest zamykane, a Chrome startuje na tym profilu bez okna (w tle),
//  - callout, który w tle nie dojdzie do końca, otwiera okno konta na stronie tokena do dokończenia ręcznie.
// Strona dostarcza tylko to, co jej własne: adresy, etykiety logowania i kroki publikacji (`CalloutSite`).

const puppeteerAny = puppeteer as any;

export type SiteLoginState = 'logged_in' | 'logged_out' | 'verification' | 'unknown' | 'closed';

export interface SiteLoginStatus {
  state: SiteLoginState;
  message: string;
  /** przeglądarka konta działa w tle (bez okna) — po ręcznym zalogowaniu */
  background?: boolean;
  /** saldo konta na stronie w USD (np. „$1,20 cash” na fomo), gdy strona je pokazuje */
  cashUsd?: number | null;
}

/** Część zależna od strony. `A` — dane calloutu (zawsze z tekstem). */
export interface CalloutSite<A extends { text: string }> {
  /** nazwa w komunikatach i nazwa kolumny w panelu, np. „GMGN” */
  name: string;
  defaultBaseUrl: string;
  /** strona startowa do sprawdzania logowania, np. „/?chain=sol” */
  homePath: string;
  /** katalog profili w data/, np. „gmgn-chrome” (pod nim podkatalog na portfel) */
  profileDirName: string;
  /** etykiety przycisków logowania widocznych tylko dla niezalogowanego */
  loginLabels: string[];
  /** element, który jest na w pełni wczytanej stronie (zalogowanej i nie) */
  loadedSelector: string;
  /**
   * etykiety przycisków widocznych TYLKO po zalogowaniu — gdy podane, „zalogowany” wymaga jednego z nich (sam brak
   * przycisku logowania nie wystarcza: okienko logowania go zasłania i okno zamykałoby się w trakcie logowania)
   */
  loggedInLabels?: string[];
  tokenPath(args: A): string;
  /** kroki publikacji na stronie tokena — wołane już po potwierdzeniu, że konto jest zalogowane */
  publishSteps(page: Page, args: A, confirmMs: number): Promise<CalloutOpenResult>;
  /** dane konta czytane ze strony przy każdym sprawdzeniu zalogowanego konta (np. saldo) */
  readAccount?(page: Page): Promise<{ cashUsd: number | null }>;
  windowSize?: string;
  /**
   * W tle od razu ukryte okno (zwykły Chrome poza ekranem, bez ikony na pasku zadań — tylko Windows) zamiast Chrome bez
   * okna. Dla stron, które pokazują Cloudflare przeglądarce bez okna (GMGN): logowanie i tło to wtedy ta sama
   * przeglądarka, więc ciasteczko Cloudflare z logowania (cf_clearance) zostaje ważne.
   */
  preferHiddenWindow?: boolean;
}

/** Plik w profilu konta: „w tle używaj ukrytego okna, nie Chrome bez okna” (strona pokazywała Cloudflare w headless). */
export const HIDDEN_WINDOW_MARKER = '.soldesk-hidden-window';

const HEADLESS_NOTE =
  ' Serwer nie ma ekranu, więc okna do logowania nie da się pokazać — zaloguj ten profil na komputerze z ekranem i skopiuj go na serwer.';

function loginMessages(site: string, mode: CalloutBrowserMode): Record<SiteLoginState, string> {
  const again = ` Kliknij „Zaloguj” w kolumnie ${site} przy tym portfelu — otworzy się okno Chrome do ręcznego logowania.`;
  if (mode === 'background') {
    return {
      logged_in: `Zalogowano na ${site} — przeglądarka tego konta działa w tle.`,
      logged_out: `To konto nie jest już zalogowane na ${site}.${again}`,
      verification: `${site} pokazuje weryfikację „czy nie jesteś botem” (Cloudflare), której nie da się przejść w tle.${again}`,
      unknown: `Nie udało się ustalić, czy to konto jest zalogowane na ${site}.${again}`,
      closed: `Przeglądarka ${site} nie jest uruchomiona.`,
    };
  }
  const note = mode === 'forced' ? HEADLESS_NOTE : '';
  const after = mode === 'window' ? ' Po zalogowaniu okno samo się zamknie, a konto będzie działać w tle.' : '';
  return {
    logged_in: `Zalogowano na ${site}.`,
    logged_out: `Nie jesteś zalogowany na ${site}. Zaloguj się ręcznie w otwartym oknie Chrome.${after}${note}`,
    verification: `${site} pokazuje weryfikację „czy nie jesteś botem” (Cloudflare). Przejdź ją w otwartym oknie Chrome.${after}${note}`,
    unknown: `Nie udało się ustalić, czy jesteś zalogowany na ${site}. Sprawdź okno Chrome i kliknij „Zaloguj” w kolumnie ${site} jeszcze raz.`,
    closed: `Okno ${site} nie jest otwarte.`,
  };
}

// ---------------------------------------------------------------------------
//  Helpery DOM wspólne dla stron (widoczność liczona z prostokątów — panele `position: fixed` też się liczą)
// ---------------------------------------------------------------------------
/** Czy na stronie jest WIDOCZNY przycisk o jednej z etykiet (ukryte wersje mobilne się nie liczą). */
export async function visibleButtonWithText(page: Page, labels: string[]): Promise<boolean> {
  return page.evaluate((wanted: string[]) => {
    const doc: any = (globalThis as any).document;
    return [...doc.querySelectorAll('button, [role="button"]')].some(
      (b: any) => b.getClientRects().length > 0 && wanted.includes((b.textContent || '').replace(/\s+/g, ' ').trim()),
    );
  }, labels);
}

const POPUP_STEP = /^(next|finish|done|got it|ok|skip|close|dalej|zakończ|gotowe|zamknij|pomiń|rozumiem)$/i;

/** Zamyka okienka zapowiedzi/samouczków (krzyżyk albo kolejne „Next”…„Finish”). Okienek z polami (logowanie) nie rusza. */
export async function dismissPopups(page: Page): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const clicked = await page.evaluate((stepSrc: string) => {
      const step = new RegExp(stepSrc, 'i');
      const doc: any = (globalThis as any).document;
      const modal = [...doc.querySelectorAll('.pi-modal, [role="dialog"]')].find(
        (m: any) => m.getClientRects().length > 0 && !m.querySelector('input, textarea, [contenteditable="true"]'),
      ) as any;
      if (!modal) return false;
      const buttons = [...modal.querySelectorAll('button')].filter((b: any) => b.getClientRects().length > 0 && !b.disabled) as any[];
      const close = modal.querySelector('.pi-modal-close, [aria-label="Close"], [aria-label="close"]');
      const next = buttons.find((b) => step.test((b.textContent || '').trim()));
      const target = next ?? (close && close.getClientRects().length > 0 ? close : null);
      if (!target) return false;
      target.click();
      return true;
    }, POPUP_STEP.source);
    if (!clicked) return;
    await sleep(500);
  }
}

const SEEN_ATTR = 'data-soldesk-seen';

/**
 * Oznacza widoczne pola, których podpowiedź pasuje do `hint`, a zdejmuje znacznik z ukrytych. Woła się to PRZED
 * kliknięciem przycisku otwierającego panel calloutu — potem `findFieldByHint(..., true)` bierze tylko nowe pola.
 */
export async function markVisibleFields(page: Page, hint: RegExp): Promise<void> {
  await page.evaluate(
    (src: string, attr: string) => {
      const re = new RegExp(src, 'i');
      // bez eval: strony z CSP blokują eval wewnątrz strony
      const getHint = (el: any) => el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('data-placeholder') || '';
      const doc: any = (globalThis as any).document;
      for (const el of doc.querySelectorAll('input, textarea, [contenteditable="true"]') as any) {
        if (!re.test(getHint(el))) continue;
        if (el.getClientRects().length > 0) el.setAttribute(attr, '1');
        else el.removeAttribute(attr);
      }
    },
    hint.source,
    SEEN_ATTR,
  );
}

/** Widoczne pole z pasującą podpowiedzią; `onlyNew` — bez oznaczonych przez `markVisibleFields`. Najniższe na ekranie. */
export async function findFieldByHint(page: Page, hint: RegExp, onlyNew: boolean): Promise<ElementHandle | null> {
  const handle = await page.evaluateHandle(
    (src: string, attr: string, newOnly: boolean) => {
      const re = new RegExp(src, 'i');
      // bez eval: strony z CSP blokują eval wewnątrz strony
      const getHint = (el: any) => el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('data-placeholder') || '';
      const doc: any = (globalThis as any).document;
      const fields = [...doc.querySelectorAll('input, textarea, [contenteditable="true"]')].filter((el: any) => {
        if (el.getClientRects().length === 0 || el.disabled || el.readOnly) return false;
        if (newOnly && el.hasAttribute(attr)) return false;
        return re.test(getHint(el));
      }) as any[];
      fields.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      return fields[0] ?? null;
    },
    hint.source,
    SEEN_ATTR,
    onlyNew,
  );
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

/**
 * Przycisk wysłania obok pola: najpierw przycisk z etykietą, potem przycisk-ikona na prawo od pola w tym samym
 * wierszu. Szukamy tylko w kilku najbliższych przodkach pola — nigdy na całej stronie.
 */
export async function findSendButton(field: ElementHandle, labels: string[]): Promise<ElementHandle | null> {
  const handle = await field.evaluateHandle((node: any, wanted: string[]) => {
    const g: any = globalThis as any;
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    // widoczny tekst bez znaków z czcionek ikon (GMGN rysuje ikony znakiem z prywatnego zakresu Unicode wewnątrz <svg>)
    // i znaków niewidocznych — przycisk z samą ikoną ma wtedy pusty tekst, a jego nazwą jest aria-label
    const visibleText = (b: any) => norm(String(b.textContent || '').replace(/[-​-‍﻿]/g, ''));
    const name = (b: any) => norm(b.getAttribute('aria-label') || '') || visibleText(b);
    const want = wanted.map(norm);
    const f = node.getBoundingClientRect();
    let scope = node.parentElement;
    for (let depth = 0; depth < 6 && scope; depth++, scope = scope.parentElement) {
      const box = scope.getBoundingClientRect();
      // nie wychodzimy poza ramkę edytora: wyżej jest już reszta strony (inne panele, inne pola)
      if (depth > 0 && (box.height > 360 || scope.querySelectorAll('input, textarea, [contenteditable="true"]').length > 1)) break;
      // klikalne: przyciski, elementy z tabindex/role i ikony (svg) z kursorem „rączki” — strzałka wysyłania bywa divem
      const cands = [...scope.querySelectorAll('button, [role="button"], [tabindex], div, span, svg')].filter((b: any) => {
        if (b === node || b.contains(node) || b.getClientRects().length === 0 || b.disabled) return false;
        const tag = b.tagName.toLowerCase();
        if (tag === 'button' || b.getAttribute('role') === 'button' || b.hasAttribute('tabindex')) return true;
        return g.getComputedStyle(b).cursor === 'pointer' && !!b.querySelector?.('svg, path, img') || (tag === 'svg' && g.getComputedStyle(b).cursor === 'pointer');
      }) as any[];
      const byLabel = cands.find((b) => want.includes(name(b)) || want.includes(visibleText(b)) || /^(send|submit|post|wyślij)$/i.test(b.getAttribute('aria-label') || ''));
      if (byLabel) return byLabel;
      // przycisk-ikona w tym samym wierszu co pole, w jego prawej części — także W ŚRODKU ramki pola (GMGN)
      const icons = cands.filter((b) => {
        const r = b.getBoundingClientRect();
        // w ramce edytora (strzałka bywa pod polem, w rogu ramki), w prawej części szerokości pola
        return !visibleText(b) && r.width <= 64 && r.height <= 64 && r.top < box.bottom + 2 && r.bottom > box.top - 2 && r.left + r.width / 2 > f.left + f.width * 0.6;
      });
      if (icons.length) {
        // najbliżej prawej krawędzi pola; z kilku zagnieżdżonych (div > svg) — najbardziej zewnętrzny
        icons.sort((a, b) => Math.abs(a.getBoundingClientRect().left - f.right) - Math.abs(b.getBoundingClientRect().left - f.right));
        let best = icons[0];
        while (best.parentElement && icons.includes(best.parentElement)) best = best.parentElement;
        return best;
      }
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

/** Tekst wpisany w pole (input/textarea: value, contenteditable: treść); pusty po wysłaniu, null gdy pole zniknęło. */
export async function fieldText(field: ElementHandle): Promise<string | null> {
  try {
    return await field.evaluate((el: any) => (el.isConnected ? String(el.value ?? el.textContent ?? '') : null));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
//  Przeglądarka jednego konta
// ---------------------------------------------------------------------------
export interface SiteCalloutOptions {
  /** adres strony (inny tylko w testach — atrapa na localhost) */
  baseUrl?: string;
  /** ZAWSZE bez okna (bez przełączania okno → tło); domyślnie tylko serwer bez ekranu */
  headless?: boolean;
  /** tylko testy: „okno do logowania” też bez okna, żeby sprawdzić przełączanie bez otwierania okien na ekranie */
  windowHeadless?: boolean;
  /** jak długo czekać po wysłaniu na potwierdzenie, że callout się pojawił */
  confirmMs?: number;
  /** cykl życia przeglądarki w tle; domyślnie ALWAYS_ON (aplikacja używa ON_DEMAND) */
  lifecycle?: BrowserLifecycle;
}

export class SiteCalloutBrowser<A extends { text: string }> {
  private browser: Browser | null = null;
  private page: Page | null = null;
  private busy = false;
  private lastLogin: SiteLoginStatus | null = null;
  private mode: CalloutBrowserMode;
  /** okno otwarte do ręcznego dokończenia calloutu — poll nie przenosi konta w tło, dopóki użytkownik go nie zamknie */
  private manualHold = false;
  private loginWatch: ReturnType<typeof setInterval> | null = null;
  private queuedStart = false;
  private nextCheckAt = 0;
  private logoutSuspected = false;
  /**
   * „Tło” w prawdziwym oknie Chrome ustawionym poza ekranem zamiast Chrome bez okna. Włącza się samo (i zostaje
   * zapamiętane w profilu), gdy strona pokazuje Cloudflare przeglądarce bez okna — np. GMGN wykrywa tryb headless.
   */
  private hiddenWindow: boolean;
  private readonly site: CalloutSite<A>;
  private readonly profileDir: string;
  private readonly baseUrl: string;
  private readonly forceHeadless: boolean;
  private readonly windowHeadless: boolean;
  private readonly confirmMs: number;
  private readonly lifecycle: BrowserLifecycle;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** trwa samo sprawdzenie w tle (bez akcji użytkownika) — po nim Chrome zamyka się od razu, nie po idleCloseMs */
  private checkOnly = false;
  /** ekran osoby, która ostatnio kliknęła „Zaloguj”/callout dla tego konta (np. „:2”); null = domyślny ekran procesu */
  private windowDisplay: string | null = null;
  /** trwające zamykanie Chrome — nowy start na tym profilu czeka na nie (inaczej SingletonLock) */
  private closing: Promise<void> | null = null;

  constructor(site: CalloutSite<A>, profileDir: string, opts: SiteCalloutOptions = {}) {
    this.site = site;
    this.profileDir = profileDir;
    this.baseUrl = (opts.baseUrl ?? site.defaultBaseUrl).replace(/\/+$/, '');
    this.forceHeadless = opts.headless ?? DEFAULT_HEADLESS;
    this.windowHeadless = opts.windowHeadless ?? false;
    this.confirmMs = opts.confirmMs ?? 12_000;
    this.lifecycle = opts.lifecycle ?? ALWAYS_ON;
    this.mode = this.forceHeadless ? 'forced' : hasLoginMarker(profileDir) ? 'background' : 'window';
    this.hiddenWindow = fs.existsSync(path.join(profileDir, HIDDEN_WINDOW_MARKER)) || (!!site.preferHiddenWindow && process.platform === 'win32');
    // na żądanie: po restarcie serwera konto zalogowane wcześniej od razu „zalogowane” (z profilu), bez startu Chrome;
    // prawdziwe sprawdzenie w terminie liczonym od ostatniego potwierdzenia
    const marker = this.lifecycle.trustMarker && this.mode === 'background' ? readLoginMarker(profileDir) : null;
    if (marker) {
      this.lastLogin = { ...this.status('logged_in'), message: this.idleMessage };
      this.nextCheckAt = firstCheckAt(this.lifecycle, marker.at);
    }
  }

  private get onDemand(): boolean {
    return this.lifecycle.idleCloseMs > 0;
  }

  private get idleMessage(): string {
    return `Zalogowano na ${this.site.name} — Chrome tego konta uruchamia się tylko do calloutu i sprawdzenia, poza tym jest zamknięty (oszczędza RAM).`;
  }

  /** Po pracy w tle: zamknięcie Chrome po chwili bezczynności (ON_DEMAND). Każda nowa akcja odwołuje zamknięcie. */
  private scheduleIdleClose(): void {
    this.clearIdleClose();
    if (!this.onDemand) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.busy || this.queuedStart || this.mode !== 'background' || this.manualHold || !this.browser) return;
      if (this.lastLogin?.state === 'logged_in') this.lastLogin = { ...this.lastLogin, message: this.idleMessage };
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

  /** Stan bez czekania (ostatni znany albo z markera logowania) — gdy prawdziwe sprawdzenie trwa za długo. */
  quickStatus(): SiteLoginStatus {
    return this.busyStatus();
  }

  private busyStatus(): SiteLoginStatus {
    if (this.lastLogin) return this.lastLogin;
    // pierwsze uruchomienie po restarcie serwera — konto zalogowane wcześniej startuje w tle
    if (hasLoginMarker(this.profileDir)) return { ...this.status('logged_in'), message: `Uruchamiam w tle konto zalogowane na ${this.site.name}…` };
    return { state: 'unknown', message: `Okno ${this.site.name} jest właśnie zajęte — poczekaj chwilę.` };
  }

  private status(state: SiteLoginState): SiteLoginStatus {
    let message = loginMessages(this.site.name, this.mode)[state];
    if (state === 'logged_in' && this.mode === 'background' && this.hiddenWindow) {
      message = `Zalogowano na ${this.site.name} — konto działa w tle, w ukrytym oknie Chrome (poza ekranem), bo ${this.site.name} pokazuje Cloudflare przeglądarce bez okna.`;
    }
    return { state, message, background: this.mode === 'background' };
  }

  /** Czy przeglądarka w tle ma być prawdziwym oknem poza ekranem (a nie Chrome bez okna). */
  get usesHiddenWindow(): boolean {
    return this.hiddenWindow;
  }

  /**
   * Odczyt stanu w tle. Gdy Chrome bez okna dostaje Cloudflare, przełączamy to konto na ukryte prawdziwe okno (poza
   * ekranem) i sprawdzamy jeszcze raz — Cloudflare rozpoznaje tryb headless, a zwykłego okna nie blokuje. Wybór
   * zostaje zapamiętany w profilu, więc kolejne starty w tle od razu idą w ukrytym oknie.
   */
  private async readBackground(page: Page): Promise<SiteLoginStatus> {
    const s = await this.readAt(page, false);
    if (s.state !== 'verification' || this.mode !== 'background' || this.hiddenWindow) return s;
    this.hiddenWindow = true;
    try {
      fs.writeFileSync(path.join(this.profileDir, HIDDEN_WINDOW_MARKER), new Date().toISOString());
    } catch {}
    await this.close();
    const again = await this.ensureBrowser('background');
    return this.readAt(again, false);
  }

  private noteLogin(s: SiteLoginStatus): void {
    if (s.state === 'logged_in') writeLoginMarker(this.profileDir, true);
    else if (s.state === 'logged_out') writeLoginMarker(this.profileDir, false);
  }

  /**
   * `want` — wymuszony tryb; działająca przeglądarka w innym trybie jest zamykana i uruchamiana od nowa na tym samym
   * profilu. Bez `want`: działająca zostaje, a nowa startuje w tle, jeśli konto było zalogowane ręcznie, inaczej z oknem.
   */
  private async ensureBrowser(want?: 'window' | 'background'): Promise<Page> {
    this.clearIdleClose();
    if (this.closing) await this.closing; // Chrome tego profilu jeszcze się zamyka (np. po bezczynności)
    const target: CalloutBrowserMode = this.forceHeadless ? 'forced' : (want ?? (hasLoginMarker(this.profileDir) ? 'background' : 'window'));
    // czy TEN proces już zarządzał jakąś przeglądarką tego konta (np. oknem logowania, które za chwilę zamkniemy
    // przy przejściu w tło) — jeśli tak, reconnect niżej jest wyłączony: inaczej mógłby się podłączyć do przeglądarki,
    // którą sami właśnie zamykamy (wyścig z `close()` poniżej), zamiast uruchomić naprawdę nową, czystą w tle
    const hadOwnBrowser = !!this.browser;
    if (this.browser && this.page) {
      // nie page.title(): rzuca w trakcie przekierowań logowania i zabijało okno w chwili zalogowania (browserAlive)
      if (browserAlive(this.browser, this.page) && (!want || this.mode === target)) return this.page;
      await this.close();
    }
    fs.mkdirSync(this.profileDir, { recursive: true });
    this.mode = target;
    // tło w ukrytym oknie: zwykłe okno Chrome poza ekranem (Cloudflare go nie blokuje), bez usypiania niewidocznej strony
    const hiddenReal = target === 'background' && this.hiddenWindow && !this.windowHeadless;
    // zanim uruchomimy nowego Chrome: tryb „w tle” mógł już działać jako osierocony proces sprzed awarii/restartu
    // serwera bez czystego zamknięcia (ten proces nic o nim nie wiedział — `hadOwnBrowser` fałsz) — wtedy podłączamy
    // się do niego zamiast ryzykować SingletonLock. Dla okna logowania i dla przejścia window→background WEWNĄTRZ
    // tej samej sesji procesu reconnect pomijamy: chcemy naprawdę nowej, czystej przeglądarki, nie tej co właśnie gasimy.
    let browser: Browser | null = target === 'background' && !hadOwnBrowser ? await reconnectRunningChrome(this.profileDir) : null;
    const reconnected = !!browser;
    // okno logowania — na ekranie osoby, która kliknęła; ukryte okno w tle — na ekranie, którego nikt nie ogląda
    const display = target === 'window' && !this.windowHeadless ? this.windowDisplay : hiddenReal ? hiddenWindowDisplay() : null;
    try {
      if (!browser) {
        browser = await puppeteerAny.launch({
          // okno tylko do ręcznego logowania; po zalogowaniu — w tle (bez okna albo w ukrytym oknie)
          headless: hiddenReal ? false : target !== 'window' || this.windowHeadless,
          userDataDir: this.profileDir, // osobny profil Chrome dla każdego konta — logowanie zostaje zapamiętane
          ...(SYSTEM_CHROME ? { executablePath: SYSTEM_CHROME } : {}),
          args: [
            ...(NO_SANDBOX ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
            '--disable-dev-shm-usage',
            '--disable-blink-features=AutomationControlled',
            '--disable-infobars',
            '--disable-extensions',
            `--window-size=${this.site.windowSize ?? '1600,950'}`,
            '--no-first-run',
            ...(hiddenReal
              ? ['--window-position=-32000,-32000', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
              : []),
            ...LEAN_CHROME_ARGS,
            ...(target === 'window' && !this.windowHeadless ? loginWindowArgs(Number((this.site.windowSize ?? '1600,950').split(',')[1]) || 950) : []),
          ],
          ignoreDefaultArgs: ['--enable-automation'],
          defaultViewport: null,
          ...(display ? { env: { ...process.env, DISPLAY: display } } : {}),
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/existing browser session|already in use|SingletonLock/i.test(msg)) {
        throw new UserError(`Okno Chrome z ${this.site.name} z poprzedniego uruchomienia jest nadal otwarte — zamknij je i spróbuj ponownie.`);
      }
      throw err;
    }
    if (!browser) throw new Error(`Nie udało się ani podłączyć, ani uruchomić przeglądarki ${this.site.name}`);
    const page = (await browser.pages())[0] ?? (await browser.newPage());
    // ukryte okno: bez przycisku na pasku zadań i pod Alt+Tab (Windows) — tylko dla świeżo uruchomionego, nie reconnect
    // (osierocony proces miał to już ustawione przy swoim starcie); błąd nie przerywa pracy — okno jest poza ekranem tak czy inaczej
    if (hiddenReal && !reconnected) await hideBrowserFromTaskbar(browser.process()?.pid).catch(() => 0);
    // zamknięte okno: konto zalogowane ręcznie wraca przy następnym pollu w tle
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
    return page;
  }

  /**
   * Po skończonej akcji konto w tle czeka na pustej stronie: żywa strona (wykresy, ceny, feed) zjadała do 36% rdzenia
   * na konto, a kont jest kilkadziesiąt. Sesja zostaje w profilu; sprawdzenie i publikacja same wracają na stronę.
   * (Nie zamrażanie strony: Chrome zostawia ją potem trwale „hidden” i publikacja trwa minuty.)
   */
  private async parkIdle(): Promise<void> {
    if (this.mode !== 'background' || this.manualHold || !this.page) return;
    await this.page.goto('about:blank').catch(() => undefined);
    this.scheduleIdleClose();
  }

  private onSite(url: string): boolean {
    return url === this.baseUrl || url.startsWith(this.baseUrl + '/');
  }

  /**
   * Strony z websocketami nie osiągają `networkidle2`, więc: do 90 s na sam dokument (obciążony serwer potrafi
   * ładować dłużej niż dawne 30 s), potem najwyżej 15 s na uspokojenie sieci. Limit czasu nie przerywa pracy.
   */
  private async goto(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    } catch (err) {
      if (!/timeout/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 15_000 }).catch(() => undefined);
  }

  /**
   * `interactive` (jawna akcja użytkownika): zamyka okienka zapowiedzi; `clickLogin`: klika przycisk logowania, żeby
   * otworzyć logowanie w oknie. Cykliczny poll z panelu tylko czyta stan i niczego nie klika — inaczej zamykałby
   * okienko logowania, w którym użytkownik akurat się loguje.
   */
  private async readLogin(page: Page, interactive: boolean, clickLogin = interactive, waitMs = 10_000): Promise<SiteLoginStatus> {
    const end = Date.now() + waitMs;
    let clearSince: number | null = null;
    let signInSince: number | null = null;
    while (Date.now() < end) {
      const title = await page.title().catch(() => '');
      if (/just a moment|cierpliwo|attention required/i.test(title) || (await page.$('#challenge-form, #challenge-running, iframe[src*="challenges.cloudflare.com"]'))) {
        return this.status('verification');
      }
      if (interactive) await dismissPopups(page);
      if (await visibleButtonWithText(page, this.site.loginLabels)) {
        if (clickLogin) {
          await clickButtonWithText(page, this.site.loginLabels);
          return this.status('logged_out');
        }
        // tuż po wczytaniu strona pokazuje przycisk logowania, zanim przywróci sesję — wylogowanie dopiero, gdy się utrzymuje
        signInSince ??= Date.now();
        if (Date.now() - signInSince >= 5000) return this.status('logged_out');
        clearSince = null;
        await sleep(300);
        continue;
      }
      signInSince = null;
      // brak przycisku logowania na w pełni wczytanej stronie = zalogowany; czekamy chwilę, bo nagłówek dociąga się później
      const loaded =
        (await page.$(this.site.loadedSelector)) !== null && (!this.site.loggedInLabels || (await visibleButtonWithText(page, this.site.loggedInLabels)));
      if (loaded) {
        clearSince ??= Date.now();
        if (Date.now() - clearSince >= 1500) {
          const account = this.site.readAccount ? await this.site.readAccount(page).catch(() => ({ cashUsd: null })) : {};
          return { ...this.status('logged_in'), ...account };
        }
      } else {
        clearSince = null;
      }
      await sleep(300);
    }
    return this.status('unknown');
  }

  /** Odczyt stanu logowania na stronie (bez zmiany trybu przeglądarki). */
  private async readAt(page: Page, interactive: boolean): Promise<SiteLoginStatus> {
    const url = page.url();
    if (!this.onSite(url)) {
      // poll nie przenosi okna z powrotem: użytkownik może być w trakcie logowania na innej stronie (Google, Apple, Telegram)
      if (!interactive && url !== 'about:blank') {
        return { state: 'unknown', message: `Okno jest teraz poza ${this.site.name} (np. logowanie przez Google) — dokończ je w oknie Chrome.` };
      }
      await this.goto(page, this.baseUrl + this.site.homePath);
      // strona wczytana od zera (konto w tle czeka na about:blank) — przy wielu kontach naraz nagłówek z kontem
      // potrafi się pojawić dopiero po kilkunastu sekundach
      return this.readLogin(page, interactive, interactive, 25_000);
    }
    return this.readLogin(page, interactive);
  }

  /** Konto zalogowane ręcznie w oknie → zamykamy okno i uruchamiamy Chrome bez okna na tym samym profilu. */
  private async toBackground(): Promise<SiteLoginStatus> {
    writeLoginMarker(this.profileDir, true);
    const page = await this.ensureBrowser('background');
    return this.readBackground(page);
  }

  private async runCheck(interactive: boolean): Promise<SiteLoginStatus> {
    if (this.busy) return this.busyStatus();
    this.busy = true;
    try {
      let page = await this.ensureBrowser();
      // w tle niczego nie klikamy: okna nie widać, a logowanie i tak musi zrobić człowiek; Cloudflare w trybie bez okna
      // przełącza konto na ukryte okno (readBackground)
      let s = this.mode === 'background' ? await this.readBackground(page) : await this.readAt(page, interactive);
      if (interactive && this.mode === 'background' && s.state !== 'logged_in') {
        // „Zaloguj”, a konto w tle nie jest zalogowane → widoczne okno do ręcznego logowania
        page = await this.ensureBrowser('window');
        s = await this.readAt(page, true);
      }
      // automatyczne sprawdzenie w tle nie zdążyło ustalić stanu w limicie czasu (obciążony serwer, strona nie
      // doładowała) — to NIE jest sygnał wylogowania (tym jest dopiero widoczny i utrzymujący się przycisk logowania,
      // patrz readLogin); przy zaufanym znaczniku zostajemy przy ostatnim dobrym stanie, żeby przeciążenie nie
      // zrzucało zalogowanych kont do „czeka na logowanie” (i nie wypadały przez to z rotacji auto-calloutu)
      if (!interactive && s.state === 'unknown' && this.lastLogin?.state === 'logged_in' && this.lifecycle.trustMarker && hasLoginMarker(this.profileDir)) {
        this.nextCheckAt = Date.now() + nextCheckDelay(this.lifecycle, 'unknown');
        return this.lastLogin;
      }
      // pierwsze „wylogowanie” z kontroli w tle tylko zapowiada ponowne sprawdzenie (confirmLogout)
      const d = confirmLogout(this.logoutSuspected, s.state, !interactive && this.mode === 'background' && hasLoginMarker(this.profileDir));
      this.logoutSuspected = d.suspected;
      if (d.hold) {
        this.nextCheckAt = Date.now() + LOGOUT_CONFIRM_DELAY_MS;
        return this.lastLogin?.state === 'logged_in' ? this.lastLogin : (this.lastLogin = this.status('unknown'));
      }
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
  private async startInBackground(): Promise<SiteLoginStatus> {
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

  /** Przycisk „Zaloguj” przy portfelu: otwiera okno do ręcznego logowania i klika w nim przycisk logowania strony. */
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

  async checkLogin(): Promise<SiteLoginStatus> {
    if (!(await this.waitIdle())) return { state: 'unknown', message: `Okno ${this.site.name} jest zajęte dłużej niż minutę — spróbuj ponownie.` };
    return this.runCheck(true);
  }

  /**
   * Okno konta na ekranie osoby, która kliknęła — do ręcznej pracy na stronie (np. podłączenie X do profilu GMGN).
   * Konto zostaje w oknie (poll nie przenosi go w tło), dopóki człowiek go nie zamknie; potem wraca w tło.
   */
  async openWindow(path: string): Promise<{ status: 'ok' | 'busy'; message: string }> {
    if (this.forceHeadless) throw new UserError(`Serwer działa bez okien (tryb headless) — okna ${this.site.name} nie da się pokazać.`);
    if (!(await this.waitIdle())) return { status: 'busy', message: `Okno ${this.site.name} jest zajęte dłużej niż minutę (callout albo sprawdzanie) — spróbuj ponownie.` };
    this.busy = true;
    try {
      this.stopLoginWatch();
      const page = await this.ensureBrowser('window');
      this.manualHold = true;
      await this.goto(page, this.baseUrl + path);
      await dismissPopups(page).catch(() => undefined);
      return { status: 'ok', message: `Otworzyłem okno ${this.site.name} tego konta na Twoim ekranie serwera. Po skończeniu zamknij okno — konto wróci w tło.` };
    } finally {
      this.busy = false;
    }
  }

  async loginStatusIfOpen(): Promise<SiteLoginStatus> {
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
    return this.runCheck(false);
  }

  async publish(args: A, opts: CalloutRunOpts = {}): Promise<CalloutOpenResult> {
    if (!(await this.waitIdle())) return { status: 'partial', message: `Okno ${this.site.name} jest zajęte dłużej niż minutę — spróbuj ponownie.` };
    const url = this.baseUrl + this.site.tokenPath(args);
    const result = await this.publishOnce(args, url);
    // auto-publikacja (serwer, bez człowieka przy ekranie): nieudany callout NIE otwiera okna do ręcznego dokończenia —
    // takie okno zostawało na ekranie serwera, trzymało konto poza tłem i blokowało restart „gdy bezczynny”
    if (opts.auto) return result;
    // tryb sprawdzamy PO calloucie: przeglądarka mogła dopiero wystartować (w tle, jeśli konto było zalogowane)
    return this.finishManually(result, this.mode === 'background', url);
  }

  private async publishOnce(args: A, url: string): Promise<CalloutOpenResult> {
    this.busy = true;
    try {
      const page = await this.ensureBrowser();
      await this.goto(page, url);
      // okienka zapowiedzi zamykamy zawsze (zasłaniają przyciski), ale przycisk logowania klikamy tylko w widocznym
      // oknie — w tle konto trzeba zalogować ręcznie przyciskiem „Zaloguj” przy portfelu
      // przeglądarka konta w tle startuje na zimno, a strona tokena renderuje się wolno — 10 s nie wystarczało (sesja 52:
      // „nie udało się ustalić, czy konto jest zalogowane”), więc przed publikacją do 30 s
      const login = await this.readLogin(page, true, this.mode !== 'background', PUBLISH_LOGIN_WAIT_MS);
      this.lastLogin = login;
      this.noteLogin(login);
      const debug = async (r: CalloutOpenResult, step: string): Promise<CalloutOpenResult> => {
        if (r.status === 'ready' || r.status === 'unconfirmed') return r;
        const file = await saveCalloutDebug(page, this.profileDir, this.site.name.toLowerCase(), step, r.message);
        return file ? { ...r, message: `${r.message} [zrzut: ${file}]` } : r;
      };
      // „nie da się ustalić” przy koncie zalogowanym wcześniej nie przerywa calloutu — jeśli konto jednak nie jest
      // zalogowane, kroki publikacji to wykażą (i zapiszą zrzut strony)
      const proceed = login.state === 'logged_in' || (login.state === 'unknown' && hasLoginMarker(this.profileDir));
      if (!proceed) return await debug({ status: 'login_required', message: login.message }, 'login');
      try {
        return await debug(await this.site.publishSteps(page, args, this.confirmMs), 'callout');
      } catch (err) {
        // błąd strony w trakcie kroków (np. element zasłonięty, strona się przeładowała) — zamiast surowego błędu w panelu
        // `partial`: konto dostaje okno na stronie tokena, a człowiek sprawdza, co zostało zrobione, i kończy ręcznie
        const msg = err instanceof Error ? err.message : String(err);
        return await debug(
          {
            status: 'partial',
            message: `Nie udało się dokończyć calloutu na ${this.site.name} (${msg}). Sprawdź w oknie Chrome, co zostało zrobione, i dokończ ręcznie — tekst jest w schowku.`,
          },
          'error',
        );
      }
    } finally {
      await this.parkIdle();
      this.busy = false;
    }
  }

  /**
   * Callout, który nie doszedł do końca (`partial`), trzeba dokończyć ręcznie — a w tle nie ma okna. Wtedy konto
   * dostaje widoczne okno na stronie tokena i zostaje w nim (poll nie przenosi go w tło), dopóki użytkownik go nie
   * zamknie. Po udanym calloucie konto wraca w tło przy najbliższym pollu.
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
      const page = await this.ensureBrowser('window');
      await this.goto(page, url).catch(() => undefined);
      await dismissPopups(page).catch(() => undefined);
    } catch (err) {
      return { status: 'partial', message: `Callout w tle nie doszedł do końca, a okna Chrome nie udało się otworzyć: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      this.busy = false;
    }
    return {
      status: 'partial',
      message: `Callout w tle nie doszedł do końca: ${leadSentence(r.message)} Otworzyłem okno Chrome tego konta na stronie tokena — dokończ callout ręcznie (tekst jest w schowku). Po zamknięciu okna konto wróci w tło.`,
    };
  }

  async close(): Promise<void> {
    // najpierw zapominamy przeglądarkę: `disconnected` z naszego własnego zamknięcia nie może wyglądać jak zamknięcie
    // okna przez użytkownika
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
//  Manager kont — osobna przeglądarka i profil Chrome dla każdego portfela
// ---------------------------------------------------------------------------
/** Adres portfela jako nazwa katalogu profilu: tylko znaki bezpieczne w ścieżce (adres Solana/EVM i tak je spełnia). */
export const WALLET_ADDRESS_RE = /^[A-Za-z0-9]{20,64}$/;

/**
 * Jedno konto strony dla dwóch portfeli (np. to samo konto FOMO dla portfela BNB i Solana): katalog profilu portfela
 * jest wtedy dowiązaniem do profilu drugiego portfela. Oba portfele dostają ten sam profil i tę samą przeglądarkę —
 * jedno logowanie, jeden Chrome (dwa Chrome na jednym profilu = SingletonLock, a kopia sesji wylogowuje się nawzajem).
 */
export function sharedProfileDir(dir: string): string {
  try {
    return fs.lstatSync(dir).isSymbolicLink() ? fs.realpathSync(dir) : dir;
  } catch {
    return dir;
  }
}

export class SiteCalloutManager<A extends { text: string }> {
  private browsers = new Map<string, SiteCalloutBrowser<A>>();
  private readonly rootDir: string;
  private readonly site: CalloutSite<A>;
  private readonly opts: SiteCalloutOptions;

  constructor(site: CalloutSite<A>, dataDir: string, opts: SiteCalloutOptions = {}) {
    this.site = site;
    this.opts = opts;
    this.rootDir = path.join(dataDir, site.profileDirName);
  }

  private get(address: string): SiteCalloutBrowser<A> {
    if (!WALLET_ADDRESS_RE.test(address)) throw new UserError('Nieprawidłowy adres portfela.');
    const dir = sharedProfileDir(path.join(this.rootDir, address));
    let b = this.browsers.get(dir);
    if (!b) {
      b = new SiteCalloutBrowser(this.site, dir, this.opts);
      this.browsers.set(dir, b);
    }
    return b;
  }

  /** Synchronicznie rzuca UserError przy złym adresie (zanim cokolwiek się uruchomi). */
  checkLogin(address: string, display: string | null = null): Promise<SiteLoginStatus> {
    const b = this.get(address);
    b.setWindowDisplay(display);
    return b.checkLogin();
  }

  /** Okno konta na stronie `path` (ekran osoby, która kliknęła) — do ręcznej pracy, np. podłączenia X. */
  openWindow(address: string, path: string, display: string | null = null): Promise<{ status: 'ok' | 'busy'; message: string }> {
    const b = this.get(address);
    b.setWindowDisplay(display);
    return b.openWindow(path);
  }

  publish(address: string, args: A, display: string | null = null, opts: CalloutRunOpts = {}): Promise<CalloutOpenResult> {
    const b = this.get(address);
    b.setWindowDisplay(display);
    return b.publish(args, opts);
  }

  async getAllStatuses(addresses: string[]): Promise<{ address: string; status: SiteLoginStatus }[]> {
    // jedno konto, którego Chrome długo startuje (kolejka startów po restarcie, obciążony serwer), nie może wstrzymać
    // odpowiedzi dla wszystkich — panel czekał wtedy w nieskończoność i pokazywał „brak zalogowanych kont”
    const results = await Promise.allSettled(
      addresses.map(async (address) => {
        const b = this.get(address);
        return { address, status: await withTimeout(b.loginStatusIfOpen(), STATUS_TIMEOUT_MS, () => b.quickStatus()) };
      }),
    );
    return results.map((r, i) =>
      r.status === 'fulfilled' ? r.value : { address: addresses[i]!, status: { state: 'unknown', message: `Błąd podczas odczytu stanu ${this.site.name}` } as SiteLoginStatus },
    );
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.browsers.values()].map((b) => b.close()));
    this.browsers.clear();
  }
}

/** Adresy portfeli z parametru `?addrs=a,b,c` (tylko poprawne, bez powtórzeń, maks. 100). */
export function parseAddrsQuery(query: unknown): string[] {
  const raw = String((query as { addrs?: string } | undefined)?.addrs ?? '');
  const list = raw
    .split(',')
    .map((a) => a.trim())
    .filter((a) => WALLET_ADDRESS_RE.test(a));
  return [...new Set(list)].slice(0, 100);
}
