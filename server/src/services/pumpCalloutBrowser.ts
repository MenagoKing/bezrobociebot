import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import type { Browser, Page, ElementHandle } from 'puppeteer';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { formatZodError } from '../config/schema.ts';
import { UserError } from '../core/util.ts';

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
const SYSTEM_CHROME = process.env.CHROME_PATH || findSystemChrome();

// ---------------------------------------------------------------------------
//  Typy i stałe
// ---------------------------------------------------------------------------
export type CalloutOpenStatus = 'ready' | 'login_required' | 'partial';
export type PumpLoginState = 'logged_in' | 'logged_out' | 'terms' | 'verification' | 'unknown' | 'closed';

export interface PumpLoginStatus {
  state: PumpLoginState;
  account: string | null;
  message: string;
}

const TERMS_LABELS = ['Agree and continue', 'Zaakceptuj i kontynuuj'];
const LOGIN_MESSAGES: Record<PumpLoginState, string> = {
  logged_in: 'Zalogowano na pump.fun.',
  logged_out: 'Nie jesteś zalogowany na pump.fun. Zaloguj się w otwartym oknie Chrome (tylko raz — okno to zapamięta) i sprawdź ponownie.',
  terms: 'pump.fun czeka na akceptację regulaminu w otwartym oknie Chrome. Zaakceptuj go, zaloguj się i sprawdź ponownie.',
  verification: 'pump.fun pokazuje weryfikację „czy nie jesteś botem” (Cloudflare). Przejdź ją ręcznie w oknie Chrome i sprawdź ponownie. Jeśli strona nie przepuszcza tego okna, użyj przycisku „Kopiuj i otwórz pump.fun”.',
  unknown: 'Nie udało się ustalić, czy jesteś zalogowany na pump.fun. Sprawdź okno Chrome i spróbuj ponownie.',
  closed: 'Okno pump.fun nie jest otwarte.',
};

export interface CalloutOpenResult {
  status: CalloutOpenStatus;
  message: string;
}

const CREATE_LABELS = ['Create', 'Utwórz'];
const CALLOUT_LABELS = ['Callout'];
const SIGN_IN_LABELS = ['Sign in', 'Log in', 'Zaloguj'];
const COOKIE_ACCEPT_LABELS = ['Accept all', 'Akceptuj wszystko', 'Accept', 'Akceptuję'];
const PUBLISH_LABELS = ['Post', 'Publish', 'Submit', 'Opublikuj', 'Zatwierdź', 'Share', 'Callout'];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

async function waitVisible(page: Page, selector: string, ms: number): Promise<ElementHandle | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const el = await firstVisible(page, selector);
    if (el) return el;
    await sleep(250);
  }
  return null;
}

async function findButtonWithText(page: Page, labels: string[]): Promise<ElementHandle | null> {
  for (const label of labels) {
    const elements = await page.$$('button, a, [role="button"], [role="menuitem"]');
    for (const el of elements) {
      const text = await el.evaluate((node) => node.textContent?.trim() || '');
      if (text === label) return el;
    }
  }
  return null;
}

/** Klika pierwszy pasujący przycisk — tylko dla akcji zainicjowanych wprost przez użytkownika (patrz `readLogin`). */
async function clickButtonWithText(page: Page, labels: string[]): Promise<boolean> {
  const el = await findButtonWithText(page, labels);
  if (!el) return false;
  await el.click();
  return true;
}

/** Samo sprawdzenie, czy przycisk jest widoczny — bez klikania (bezpieczne do cyklicznego odpytywania w tle). */
async function hasButtonWithText(page: Page, labels: string[]): Promise<boolean> {
  return (await findButtonWithText(page, labels)) !== null;
}

async function acceptCookiesIfPresent(page: Page): Promise<void> {
  const btn = await waitVisible(page, 'button', 3000);
  if (!btn) return;
  await clickButtonWithText(page, COOKIE_ACCEPT_LABELS);
}

// ---------------------------------------------------------------------------
//  Klasa pojedynczej przeglądarki
// ---------------------------------------------------------------------------
export class PumpCalloutBrowser {
  private browser: Browser | null = null;
  private page: Page | null = null;
  private busy = false;
  private lastLogin: PumpLoginStatus | null = null;
  private readonly profileDir: string;

  constructor(profileDir: string) {
    this.profileDir = profileDir;
  }

  private async alive(): Promise<boolean> {
    if (!this.browser || !this.page) return false;
    try {
      await this.page.title();
      return true;
    } catch {
      await this.close();
      return false;
    }
  }

  private async ensureBrowser(): Promise<{ browser: Browser; page: Page }> {
    if (await this.alive()) return { browser: this.browser!, page: this.page! };
    fs.mkdirSync(this.profileDir, { recursive: true });

    let browser: Browser;
    try {
      // launch przez `any`, bo typy puppeteer-extra nie zawierają launch
    browser = await puppeteerAny.launch({
      headless: 'new',                     // ← this is the real headless, not the old detectable one
      userDataDir: this.profileDir,        // uses the profile you just authenticated
      ...(SYSTEM_CHROME ? { executablePath: SYSTEM_CHROME } : {}),
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--disable-extensions',
        '--disable-gpu',
        '--window-size=1280,900',
        '--disable-setuid-sandbox',
        '--no-first-run',
        '--no-zygote',
        '--single-process',
        '--ignore-certificate-errors',
        '--ignore-ssl-errors',
        '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      ],
      ignoreDefaultArgs: ['--enable-automation'],
      defaultViewport: null,
    });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/istniejącej sesji|existing browser session|already in use|SingletonLock/i.test(msg)) {
        throw new UserError('Okno Chrome z pump.fun z poprzedniego uruchomienia jest nadal otwarte — zamknij je i spróbuj ponownie.');
      }
      throw err;
    }

    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    this.browser = browser;
    this.page = page;
    return { browser, page };
  }

  /**
   * `interactive=true` (przycisk „Zaloguj”, jawna akcja użytkownika): klika „Agree”/„Sign in”, żeby
   * ruszyć proces logowania. `interactive=false` (cykliczne odpytywanie w tle co kilka sekund): TYLKO
   * czyta stan, nigdy nie klika — klikanie „Sign in” przy każdym pollu otwierałoby za każdym razem nowe
   * okienko logowania Google, zamykając to, w którym użytkownik akurat się loguje.
   */
  private async readLogin(page: Page, interactive: boolean): Promise<PumpLoginStatus> {
    const status = (state: PumpLoginState, account: string | null = null): PumpLoginStatus => ({ state, account, message: LOGIN_MESSAGES[state] });
    const end = Date.now() + (interactive ? 12_000 : 3_000);
    while (Date.now() < end) {
      const title = await page.title().catch(() => '');
      if (/just a moment|cierpliwo|attention required/i.test(title) || (await page.$('#challenge-form, #challenge-running, iframe[src*="challenges.cloudflare.com"]'))) {
        return status('verification');
      }
      if (interactive) {
        await acceptCookiesIfPresent(page);
        if (await clickButtonWithText(page, TERMS_LABELS)) return status('terms');
        if (await clickButtonWithText(page, SIGN_IN_LABELS)) return status('logged_out');
      } else {
        if (await hasButtonWithText(page, TERMS_LABELS)) return status('terms');
        if (await hasButtonWithText(page, SIGN_IN_LABELS)) return status('logged_out');
      }
      const profile = await page.$('a[href^="/profile/"]');
      if (profile) {
        const href = await profile.evaluate((el) => el.getAttribute('href') || '');
        const id = decodeURIComponent(href.split('/profile/')[1]?.split(/[?#/]/)[0] ?? '');
        const label = await profile.evaluate((el) => el.textContent?.trim() || '');
        return status('logged_in', label || id || null);
      }
      await sleep(300);
    }
    return status('unknown');
  }

  private async runCheck(interactive: boolean): Promise<PumpLoginStatus> {
    if (this.busy) return this.lastLogin ?? { state: 'unknown', account: null, message: 'Okno pump.fun jest właśnie zajęte — poczekaj chwilę.' };
    this.busy = true;
    try {
      const { page } = await this.ensureBrowser();
      const url = page.url();
      if (!url.startsWith('https://pump.fun')) {
        await page.goto('https://pump.fun/', { waitUntil: 'networkidle2' });
        await acceptCookiesIfPresent(page);
      }
      this.lastLogin = await this.readLogin(page, interactive);
      return this.lastLogin;
    } finally {
      this.busy = false;
    }
  }

  /** Jawna akcja użytkownika (przycisk „Zaloguj”) — może klikać Terms/Sign in, żeby ruszyć logowanie. */
  async checkLogin(): Promise<PumpLoginStatus> {
    return this.runCheck(true);
  }

  async loginStatusIfOpen(): Promise<PumpLoginStatus> {
    // Uwaga: nie wolno tu wołać alive() — jego page.title() nie jest chronione flagą `busy`,
    // wiec dwa odpytania nachodzace na siebie w czasie (np. odswiezenie listy botow i cykliczny
    // poll) moga trafic w sam srodek nawigacji w runCheck()/open() i zamkniec okno w polowie akcji.
    // runCheck() samo ustawia `busy` synchronicznie przed pierwszym await, wiec jest bezpieczne.
    if (this.busy) return this.lastLogin ?? { state: 'unknown', account: null, message: 'Okno pump.fun jest właśnie zajęte — poczekaj chwilę.' };
    if (!this.browser) return (this.lastLogin = { state: 'closed', account: null, message: LOGIN_MESSAGES.closed });
    // interactive=false: cykliczny poll z panelu tylko czyta stan, nigdy nie klika Sign in.
    return this.runCheck(false);
  }

  async open(args: { text: string; tokenAddress: string | null; isSolana: boolean }): Promise<CalloutOpenResult> {
    if (this.busy) return { status: 'partial', message: 'Okno pump.fun jest właśnie przygotowywane — poczekaj chwilę.' };
    this.busy = true;
    try {
      const { page } = await this.ensureBrowser();
      const url = args.isSolana && args.tokenAddress ? `https://pump.fun/coin/${args.tokenAddress}` : 'https://pump.fun/';
      await page.goto(url, { waitUntil: 'networkidle2' });
      await acceptCookiesIfPresent(page);

      const login = await this.readLogin(page, true);
      this.lastLogin = login;
      if (login.state !== 'logged_in') return { status: 'login_required', message: login.message };

      const createClicked = await clickButtonWithText(page, CREATE_LABELS);
      if (!createClicked) return { status: 'partial', message: 'Nie znalazłem przycisku Create na pump.fun. Okno jest otwarte — kliknij Create → Callout i wklej tekst (jest w schowku).' };
      await sleep(500);

      const calloutClicked = await clickButtonWithText(page, CALLOUT_LABELS);
      if (!calloutClicked) return { status: 'partial', message: 'Nie znalazłem opcji Callout po kliknięciu Create. Wybierz ją ręcznie i wklej tekst (jest w schowku).' };
      await sleep(500);

      const fieldSelector = '[role="dialog"] textarea, [role="dialog"] [contenteditable="true"], textarea, [contenteditable="true"]';
      const field = await waitVisible(page, fieldSelector, 6000);
      if (!field) return { status: 'partial', message: 'Okienko calloutu jest otwarte, ale nie znalazłem pola tekstu. Wklej tekst ręcznie (jest w schowku).' };
      await field.click();
      await field.type(args.text);
      await sleep(300);

      const published = await clickButtonWithText(page, PUBLISH_LABELS);
      if (!published) {
        return { status: 'partial', message: 'Tekst został wstawiony, ale nie udało się automatycznie opublikować callouta. Kliknij przycisk publikacji ręcznie (okno jest otwarte).' };
      }

      return { status: 'ready', message: 'Callout został opublikowany automatycznie. Sprawdź efekt na pump.fun.' };
    } finally {
      this.busy = false;
    }
  }

  async close(): Promise<void> {
    if (this.browser) {
      try {
        await this.browser.close();
      } catch {}
      this.browser = null;
      this.page = null;
    }
  }
}

// ---------------------------------------------------------------------------
//  Manager wielu przeglądarek
// ---------------------------------------------------------------------------
export class PumpCalloutManager {
  private browsers = new Map<string, PumpCalloutBrowser>();
  private dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private getProfileDir(address: string): string {
    return path.join(this.dataDir, 'pumpfun-chrome', address);
  }

  private getOrCreate(address: string): PumpCalloutBrowser {
    if (!this.browsers.has(address)) {
      const profileDir = this.getProfileDir(address);
      this.browsers.set(address, new PumpCalloutBrowser(profileDir));
    }
    return this.browsers.get(address)!;
  }

  async checkLogin(address: string): Promise<PumpLoginStatus> {
    return this.getOrCreate(address).checkLogin();
  }

  async loginStatusIfOpen(address: string): Promise<PumpLoginStatus> {
    return this.getOrCreate(address).loginStatusIfOpen();
  }

  async open(address: string, args: { text: string; tokenAddress: string | null; isSolana: boolean }): Promise<CalloutOpenResult> {
    return this.getOrCreate(address).open(args);
  }

  async getAllStatuses(addresses: string[]): Promise<{ address: string; status: PumpLoginStatus }[]> {
    const results = await Promise.allSettled(
      addresses.map(async (addr) => {
        const status = await this.getOrCreate(addr).loginStatusIfOpen();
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
  tokenAddress: z.string().trim().max(100).nullable().default(null),
  chain: z.string().max(40).nullable().default(null),
  botAddress: z.string().trim().min(1, 'Wskaż adres bota'),
});

export function registerCalloutRoutes(app: FastifyInstance, manager: PumpCalloutManager): void {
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
    return manager.checkLogin(address);
  });

  app.post('/api/callout/open-pump', async (req) => {
    const parsed = openPumpBody.safeParse(req.body ?? {});
    if (!parsed.success) throw new UserError(formatZodError(parsed.error));
    const body = parsed.data;
    return manager.open(body.botAddress, {
      text: body.text,
      tokenAddress: body.tokenAddress,
      isSolana: body.chain === 'solana',
    });
  });
}