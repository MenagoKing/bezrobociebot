import type { ElementHandle, Page } from 'puppeteer';
import { FOMO_MIN_VISIBLE_USD } from '../../../shared/calloutPlatforms.ts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { UserError } from '../core/util.ts';
import { parseTokenInput } from '../market/provider.ts';
import { clickElement, focusField, requestDisplay, sleep, textVisibleOnPage, type CalloutOpenResult } from './pumpCalloutBrowser.ts';
import { SiteCalloutBrowser, SiteCalloutManager, fieldText, parseAddrsQuery, type CalloutSite, type SiteCalloutOptions } from './siteCalloutBrowser.ts';
import { withCalloutHold, type CalloutHoldDeps } from './calloutPositionGuard.ts';
import type { PlatformFunding } from './calloutPositionGuard.ts';

// Callout na fomo.family — mechanizm (konto na portfel, ręczne logowanie w oknie, potem tło) jest wspólny
// w siteCalloutBrowser.ts, tak samo jak GMGN i pump.fun. fomo loguje przez Apple albo Google (Privy) — token sesji
// trzyma w pamięci przeglądarki, nie w ciasteczkach, dlatego każde konto ma własny profil Chrome, w którym człowiek
// loguje się raz ręcznie.
//
// Na fomo callout to „Thesis” — da się go napisać TYLKO mając pozycję w tokenie. Dlatego kroki są inne niż na GMGN:
//  1) strona tokena: fomo.family/tokens/solana/<adres>,
//  2) jeśli konto nie ma pozycji (nie ma pola Thesis ani karty pozycji „Invested / Avg entry”): sprawdza saldo
//     („$X Max” w panelu Buy), wpisuje kwotę (minimum $2) w „Enter amount” i klika „Buy <TOKEN>” — JEDEN raz,
//  3) czeka, aż pojawi się pozycja i pole Thesis („Visible to everyone”), wpisuje tekst i klika „Post”. Gdy konto ma już
//     Thesis w tym tokenie, pola nie ma — jest przycisk „Add thesis” pod wpisem, który bot klika, żeby je otworzyć.
// Zakupu nigdy nie powtarza: jeśli po kliknięciu „Buy” pozycja się nie pokaże, kończy `partial` i konto dostaje okno
// na stronie tokena, żeby człowiek sprawdził, czy zakup przeszedł.

/** fomo wymaga co najmniej tyle na pozycję w tokenie, żeby dało się napisać Thesis. */
/** FOMO pokazuje thesis w feedzie tokena dopiero od ok. 10 USD pozycji (najniższy filtr widza) — mniejsza pozycja to praktycznie niewidoczny callout */
export const FOMO_MIN_BUY_USD = FOMO_MIN_VISIBLE_USD;
/** Górny limit jednego zakupu z panelu — zabezpieczenie przed pomyłką w kwocie. */
export const FOMO_MAX_BUY_USD = 100;

/**
 * Sieci w adresie strony tokena fomo: fomo.family/tokens/<sieć>/<adres>. Nazwy wzięte z kodu aplikacji fomo
 * (mapa id sieci → nazwa w trasie `tokens/:chain/:tokenAddress`): BNB Chain to „bnb”, nie „bsc”.
 */
export const FOMO_CHAINS = ['solana', 'bnb', 'base', 'ethereum', 'monad'] as const;
export type FomoChain = (typeof FOMO_CHAINS)[number];
/** Sieci EVM (adres 0x…) — przy nich trzeba wskazać, którą; domyślnie BNB Chain. */
export const FOMO_EVM_CHAINS = ['bnb', 'base', 'ethereum', 'monad'] as const;
export type FomoEvmChain = (typeof FOMO_EVM_CHAINS)[number];

export interface FomoCalloutArgs {
  tokenAddress: string;
  chain: FomoChain;
  text: string;
  /** kwota zakupu pozycji w USD, gdy konto jej jeszcze nie ma */
  buyUsd: number;
  /** najmniejsza akceptowalna kwota: gdy na koncie jest mniej niż buyUsd, ale co najmniej tyle — kupujemy za to, co jest */
  minBuyUsd?: number;
  /**
   * Po opublikowanym Thesis sprzedaj pozycję kupioną pod callout NA STRONIE fomo (Sell → 100% → „Sell <TOKEN>”),
   * żeby pieniądze wróciły do „cash” (USDC) zamiast na łańcuch jako BNB — bez mostu BNB→USDC przed kolejnym calloutem.
   */
  sellOnPage?: boolean;
  /**
   * Bez publikacji: tylko sprzedaż całej pozycji na stronie tokena (Sell → 100%) — sprzedaż po czasie trzymania
   * (holdMode „timed”), pieniądze wracają do „cash”. Wynik: `soldOnPage` = sprzedane na stronie.
   */
  sellOnly?: boolean;
}

/**
 * Adres i sieć tokena z tego, co wkleił użytkownik: sam adres albo link (fomo.family/tokens/bnb/0x…, pump.fun/coin/…,
 * gmgn.ai/bsc/token/…, dexscreener…). Sieć z linku fomo ma pierwszeństwo; adres Solany → „solana”; adres 0x → sieć
 * wybrana w panelu (domyślnie BNB Chain).
 */
/** sieć FOMO → klucz sieci bota (sprzedaż tokenów kupionych pod callout); Monad bot nie handluje */
const FOMO_SELL_CHAIN: Record<FomoChain, string | null> = { solana: 'solana', bnb: 'bsc', base: 'base', ethereum: 'ethereum', monad: null };

export function resolveFomoToken(input: string, evmChain: FomoEvmChain = 'bnb'): { tokenAddress: string; chain: FomoChain } {
  const parsed = parseTokenInput(input);
  if (!parsed) throw new UserError('To nie wygląda na adres tokena ani link do niego.');
  if (parsed.kind === 'solana') return { tokenAddress: parsed.address, chain: 'solana' };
  const fromLink = input.match(/fomo\.family\/tokens\/([a-z]+)\//i)?.[1]?.toLowerCase();
  const linkChain = (FOMO_EVM_CHAINS as readonly string[]).includes(fromLink ?? '') ? (fromLink as FomoEvmChain) : null;
  return { tokenAddress: parsed.address, chain: linkChain ?? evmChain };
}

/** Kwota w USD z tekstu strony: „$1,20” (przecinek dziesiętny), „$1.19”, „$1,200.50”. Null, gdy brak cyfr. */
export function parseUsd(raw: string): number | null {
  const s = raw.replace(/[^\d.,]/g, '');
  if (!/\d/.test(s)) return null;
  const last = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  if (last === -1) return Number(s);
  const int = s.slice(0, last).replace(/[.,]/g, '');
  const frac = s.slice(last + 1);
  // 1–2 cyfry po ostatnim separatorze = część dziesiętna; 3 = separator tysięcy
  const n = Number(frac.length <= 2 ? `${int || '0'}.${frac}` : `${int}${frac}`);
  return Number.isFinite(n) ? n : null;
}

async function bodyText(page: Page): Promise<string> {
  return page.evaluate(() => String((globalThis as any).document.body?.innerText ?? ''));
}

/** Saldo konta z nagłówka fomo („$1,20 cash”). */
async function readCash(page: Page): Promise<number | null> {
  const m = (await bodyText(page)).match(/\$\s?(\d[\d.,]*)\s*cash/i);
  return m ? parseUsd(m[1]!) : null;
}

/** Ile da się wydać w panelu Buy („$1.19 Max”) — saldo pomniejszone o opłaty. */
async function readMaxBuy(page: Page): Promise<number | null> {
  const m = (await bodyText(page)).match(/\$\s?(\d[\d.,]*)\s*Max\b/);
  return m ? parseUsd(m[1]!) : null;
}

async function asElement(handle: Awaited<ReturnType<Page['evaluateHandle']>>): Promise<ElementHandle | null> {
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

/**
 * Pole Thesis: od napisu „Visible to everyone” w górę do najbliższego kontenera z polem tekstu. Zwraca kontener
 * (pole i przycisk „Post” są w nim), albo null, gdy konto nie ma pozycji i pola nie ma.
 */
async function findComposer(page: Page): Promise<ElementHandle | null> {
  return asElement(
    await page.evaluateHandle(() => {
      const doc: any = (globalThis as any).document;
      const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!/visible to everyone/i.test(n.nodeValue || '')) continue;
        // tylko WIDOCZNY napis na stronie — nie treść skryptów/stylów (tam ten tekst też bywa, np. w danych aplikacji)
        const host = n.parentElement;
        if (!host || host.closest('script, style, noscript, template') || host.getClientRects().length === 0) continue;
        let el = host;
        for (let i = 0; i < 8 && el; i++, el = el.parentElement) {
          const field = el.querySelector('textarea, [contenteditable="true"], input:not([type="hidden"]):not([type="checkbox"])');
          if (field && field.getClientRects().length > 0) return el;
        }
      }
      return null;
    }),
  );
}

async function composerParts(composer: ElementHandle): Promise<{ field: ElementHandle | null; post: ElementHandle | null }> {
  const field = await asElement(
    await composer.evaluateHandle((c: any) =>
      [...c.querySelectorAll('textarea, [contenteditable="true"], input:not([type="hidden"]):not([type="checkbox"])')].find((f: any) => f.getClientRects().length > 0) ?? null,
    ),
  );
  const post = await asElement(
    await composer.evaluateHandle(
      (c: any) =>
        [...c.querySelectorAll('button, [role="button"]')].find(
          (b: any) => b.getClientRects().length > 0 && /^(post|opublikuj|wyślij)$/i.test((b.textContent || '').replace(/\s+/g, ' ').trim()),
        ) ?? null,
    ),
  );
  return { field, post };
}

/** Karta pozycji („Invested” i „Avg entry”) albo pole Thesis = konto ma pozycję w tym tokenie. */
/** fomo pokazuje w feedzie Thesis od ok. $10 pozycji (filtr „Min size”) — mniejsza pozycja = Thesis niewidoczny dla innych. */
const FOMO_VISIBLE_POSITION_USD = 10;

/** Bieżąca wartość pozycji z karty pozycji („$19.49 … 20.1K Xanai · Invested $23.76”); null = nie widać karty. */
async function positionUsd(page: Page): Promise<number | null> {
  const text = await bodyText(page);
  const i = text.search(/\bInvested\b/);
  if (i < 0) return null;
  const m = /\$\s?([\d.,]+)/.exec(text.slice(Math.max(0, i - 160), i));
  return m ? Number(m[1]!.replace(/,/g, '')) : null;
}

async function hasPosition(page: Page): Promise<boolean> {
  if (await findComposer(page)) return true;
  const text = await bodyText(page);
  // 10.12: fomo pisze „Avg. entry” (z kropką) — stary wzorzec nie widział kupionej pozycji
  return /\bInvested\b/.test(text) && /Avg\.?\s*entry/i.test(text);
}

/** Duży przycisk zakupu „Buy <TOKEN>” (nie zakładka „Buy” i nie „Log in to buy …”). */
async function findBuyButton(page: Page): Promise<ElementHandle | null> {
  return asElement(
    await page.evaluateHandle(
      () =>
        [...(globalThis as any).document.querySelectorAll('button, [role="button"]')].find((b: any) => {
          const t = (b.textContent || '').replace(/\s+/g, ' ').trim();
          return b.getClientRects().length > 0 && /^buy\s+\S/i.test(t) && t.length <= 40;
        }) ?? null,
    ),
  );
}

/** Pole kwoty w panelu Buy: najbliższy kontener przycisku „Buy <TOKEN>”, który ma pole wpisu. */
async function findAmountInput(buy: ElementHandle): Promise<ElementHandle | null> {
  return asElement(
    await buy.evaluateHandle((btn: any) => {
      let el = btn.parentElement;
      for (let i = 0; i < 8 && el; i++, el = el.parentElement) {
        const input = [...el.querySelectorAll('input')].find(
          (f: any) => f.getClientRects().length > 0 && !f.disabled && !['hidden', 'checkbox', 'radio', 'range'].includes((f.type || '').toLowerCase()),
        );
        if (input) return input;
      }
      return null;
    }),
  );
}

/**
 * Ostrzeżenie fomo przy ryzykownym tokenie: „Warning: N issues — I understand the risks of trading this token” z polem
 * do zaznaczenia. Dopóki nie jest zaznaczone, „Buy” jest nieaktywny (sesja 53: każdy zakup pod Thesis kończył się tu).
 * Cały blok to jeden przycisk z kwadratem po lewej i strzałką rozwijania po prawej, więc klikamy sam kwadrat:
 * input/role=checkbox/aria-checked, a gdy go nie ma — mały kwadratowy element na lewo od napisu; za drugim razem napis.
 * Null = nie ma czego kliknąć (brak ostrzeżenia albo już zaznaczone).
 */
async function riskCheckbox(page: Page, attempt: number): Promise<ElementHandle | null> {
  return asElement(
    await page.evaluateHandle((n: number) => {
      const g: any = globalThis as any;
      const vis = (el: any) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && g.getComputedStyle(el).visibility !== 'hidden';
      };
      const re = /i understand the risks|rozumiem ryzyk/i;
      // najmniejszy widoczny element z napisem ostrzeżenia
      let text: any = null;
      for (const el of g.document.querySelectorAll('body *') as any) {
        if (vis(el) && re.test(el.textContent || '') && (!text || text.contains(el))) text = el;
      }
      if (!text) return null;
      // blok ostrzeżenia: przycisk/etykieta z napisem (na fomo cały blok to jeden przycisk), a gdy go nie ma — kolejni
      // przodkowie napisu; w każdym szukamy pola wyboru albo kwadratu, aż do 5 poziomów w górę
      const t = text.getBoundingClientRect();
      const start: any = text.closest('button, label, [role="button"]') ?? text.parentElement ?? text;
      let box: any = start;
      for (let level = 0; level < 5 && box; level++, box = box.parentElement) {
        const real = box.querySelector('input[type="checkbox"], [role="checkbox"], [aria-checked]');
        if (real) {
          const on = real.checked === true || real.getAttribute('aria-checked') === 'true';
          return on ? null : real;
        }
        if (n === 0) {
          // kwadrat: mały, prawie kwadratowy widoczny element na lewo od napisu (nie strzałka po prawej)
          const squares = [...box.querySelectorAll('*')].filter((el: any) => {
            if (!vis(el) || el.contains(text)) return false;
            const r = el.getBoundingClientRect();
            return r.width >= 8 && r.width <= 28 && Math.abs(r.width - r.height) <= 4 && r.right <= t.left + 4 && r.bottom >= t.top - 40 && r.top <= t.bottom + 10;
          });
          squares.sort((a: any, b: any) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
          if (squares.length) return squares[0];
        }
      }
      return n <= 1 ? text : null;
    }, attempt),
  );
}

/** Zaznacza ostrzeżenie o ryzyku, gdy przez nie „Buy” jest nieaktywny. True = „Buy” jest teraz aktywny. */
async function acceptRiskWarning(page: Page, buy: ElementHandle): Promise<boolean> {
  for (let attempt = 0; attempt < 2 && (await isDisabled(buy)); attempt++) {
    const el = await riskCheckbox(page, attempt);
    if (!el) break;
    await clickElement(el);
    for (const end = Date.now() + 1500; (await isDisabled(buy)) && Date.now() < end; ) await sleep(200);
  }
  return !(await isDisabled(buy));
}

/** kręcące się kółko wyceny: w przycisku „Buy” albo w panelu zakupu (pole kwoty) */
async function quoteSpinner(page: Page, buy: ElementHandle): Promise<boolean> {
  const sel = '[class*="animate-spin"], [class*="spinner"], [class*="loader"], [role="progressbar"], [aria-busy="true"]';
  const inButton = await buy.evaluate((el: any, q: string) => !!el.querySelector(q), sel).catch(() => false);
  if (inButton) return true;
  // panel zakupu: najbliższy przodek przycisku, który zawiera pole kwoty
  return buy
    .evaluate((el: any, q: string) => {
      let n = el.parentElement;
      for (let i = 0; n && i < 6; i++, n = n.parentElement) if (n.querySelector('input')) return !!n.querySelector(q);
      return false;
    }, sel)
    .catch(() => false);
}

async function isDisabled(el: ElementHandle): Promise<boolean> {
  return el.evaluate((b: any) => !!b.disabled || b.getAttribute('aria-disabled') === 'true').catch(() => true);
}

/** Po kliknięciu „Buy” fomo może pokazać okienko potwierdzenia — klikamy w nim przycisk potwierdzenia (tylko w okienku). */
/**
 * Po opublikowaniu Thesis fomo chowa pole wpisu i zostawia pod wpisem przycisk „Add thesis”. Kliknięcie go otwiera
 * pole na kolejny Thesis w tym samym tokenie.
 */
async function clickAddThesis(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const doc: any = (globalThis as any).document;
    const btn = [...doc.querySelectorAll('button, [role="button"], a')].find(
      (b: any) => b.getClientRects().length > 0 && !b.disabled && /^\+?\s*(add|new|write)\s+(a\s+)?thesis$/i.test((b.textContent || '').replace(/\s+/g, ' ').trim()),
    ) as any;
    if (!btn) return false;
    btn.click();
    return true;
  });
}

async function confirmDialogIfAny(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const doc: any = (globalThis as any).document;
    const dialog = [...doc.querySelectorAll('[role="dialog"], dialog')].find((d: any) => d.getClientRects().length > 0) as any;
    if (!dialog) return false;
    const btn = [...dialog.querySelectorAll('button')].find(
      (b: any) => b.getClientRects().length > 0 && !b.disabled && /^(confirm|confirm buy|buy|potwierdź|kup)\b/i.test((b.textContent || '').trim()),
    ) as any;
    if (!btn) return false;
    btn.click();
    return true;
  });
}

const fmt = (n: number) => `$${n.toFixed(2)}`;

/** Widoczny przycisk o dokładnie takim tekście (zakładka „Sell”, „100%”). */
async function findExactButton(page: Page, re: RegExp): Promise<ElementHandle | null> {
  return asElement(
    await page.evaluateHandle(
      (src: string, flags: string) => {
        const r = new RegExp(src, flags);
        return (
          [...(globalThis as any).document.querySelectorAll('button, [role="button"], [role="tab"]')].find(
            (b: any) => b.getClientRects().length > 0 && r.test((b.textContent || '').replace(/\s+/g, ' ').trim()),
          ) ?? null
        );
      },
      re.source,
      re.flags,
    ),
  );
}

/** Duży przycisk sprzedaży „Sell <TOKEN>” (nie sama zakładka „Sell”). */
async function findSellButton(page: Page): Promise<ElementHandle | null> {
  return findExactButton(page, /^sell\s+\S.{0,35}$/i);
}

/** Okienko potwierdzenia sprzedaży (jeśli fomo je pokaże) — klikamy potwierdzenie tylko w okienku. */
async function confirmSellDialogIfAny(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const doc: any = (globalThis as any).document;
    const dialog = [...doc.querySelectorAll('[role="dialog"], dialog')].find((d: any) => d.getClientRects().length > 0) as any;
    if (!dialog) return false;
    const btn = [...dialog.querySelectorAll('button')].find(
      (b: any) => b.getClientRects().length > 0 && !b.disabled && /^(confirm|confirm sell|sell|potwierdź|sprzedaj)\b/i.test((b.textContent || '').trim()),
    ) as any;
    if (!btn) return false;
    btn.click();
    return true;
  });
}

/**
 * Sprzedaż całej pozycji na stronie tokena w fomo: zakładka „Sell” → „100%” → „Sell <TOKEN>”. Pieniądze wracają do
 * „cash”. Sukces = karta pozycji („Invested”) zniknęła albo cash wzrósł; inaczej `sold: false` i wywołujący sprzedaje
 * po staremu, na łańcuchu. Po wszystkim wraca na zakładkę „Buy”, żeby kolejny callout zastał stronę jak zwykle.
 */
async function sellAllOnPage(page: Page): Promise<{ sold: boolean; note: string }> {
  const cashBefore = await readCash(page).catch(() => null);
  const backToBuy = async () => {
    const tab = await findExactButton(page, /^buy$/i).catch(() => null);
    if (tab) await clickElement(tab).catch(() => undefined);
  };
  try {
    const tab = await findExactButton(page, /^sell$/i);
    if (!tab) return { sold: false, note: 'nie znalazłem zakładki „Sell”' };
    await clickElement(tab);
    let pct: ElementHandle | null = null;
    for (const end = Date.now() + 5000; !pct && Date.now() < end; ) {
      pct = await findExactButton(page, /^100\s?%$/);
      if (!pct) await sleep(300);
    }
    if (!pct) return { sold: false, note: 'nie znalazłem przycisku „100%”' };
    await clickElement(pct);
    await sleep(600);
    let sell: ElementHandle | null = null;
    for (const end = Date.now() + 5000; !sell && Date.now() < end; ) {
      sell = await findSellButton(page);
      if (!sell) await sleep(300);
    }
    if (!sell) return { sold: false, note: 'nie znalazłem przycisku „Sell <TOKEN>”' };
    // wycena jak przy zakupie („Fetching quote…”) — do 20 s
    for (const end = Date.now() + 20_000; /fetching|quote|loading|pobieram/i.test(await buttonText(sell)) && Date.now() < end; ) await sleep(500);
    if (/insufficient|no balance|nothing to sell/i.test(await buttonText(sell))) return { sold: false, note: `fomo: „${await buttonText(sell)}”` };
    if ((await isDisabled(sell)) && !(await acceptRiskWarning(page, sell))) return { sold: false, note: 'przycisk „Sell” jest nieaktywny' };
    await clickElement(sell); // jedno kliknięcie — sprzedaży nie powtarzamy

    let confirmed = false;
    for (const end = Date.now() + 60_000; Date.now() < end; ) {
      if (!confirmed && (await confirmSellDialogIfAny(page).catch(() => false))) confirmed = true;
      await sleep(800);
      const held = await positionUsd(page).catch(() => null);
      const cash = await readCash(page).catch(() => null);
      const cashUp = cashBefore !== null && cash !== null && cash > cashBefore + 0.5;
      if (held === null || held < 0.5 || cashUp) {
        // „wróciło ok. $X” — ten sam zapis co przy sprzedaży na łańcuchu (do wyliczenia wyniku calloutu)
        const change = cashBefore !== null && cash !== null ? ` (cash ${fmt(cashBefore)} → ${fmt(cash)}) — wróciło ok. ${fmt(cash - cashBefore)}` : '';
        return { sold: true, note: `sprzedałem pozycję na stronie fomo${change}` };
      }
    }
    return { sold: false, note: 'kliknąłem „Sell”, ale pozycja nie zniknęła w 60 s — sprawdź w fomo' };
  } catch (err) {
    return { sold: false, note: `błąd sprzedaży na stronie: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    await backToBuy();
  }
}

/** Tekst przycisku (po zmianie kwoty fomo podmienia „Buy MHB” na np. „Insufficient balance”). */
async function buttonText(el: ElementHandle): Promise<string> {
  return el.evaluate((b: any) => (b.textContent || '').replace(/\s+/g, ' ').trim()).catch(() => '');
}

/** fomo właśnie wysyła Thesis: widoczny przycisk „Posting”. */
async function isPosting(page: Page): Promise<boolean> {
  return page
    .evaluate(() =>
      [...(globalThis as any).document.querySelectorAll('button, [role="button"]')].some(
        (b: any) => b.getClientRects().length > 0 && /^posting\b/i.test((b.textContent || '').replace(/\s+/g, ' ').trim()),
      ),
    )
    .catch(() => false);
}

/** Komunikat fomo „Wallet connection failed. Refresh the page to try again.” widoczny na stronie. */
async function walletConnectionFailed(page: Page): Promise<boolean> {
  // tylko WIDOCZNY tekst (innerText) — textContent obejmuje też skrypty, w których ten napis może siedzieć zawsze
  return page.evaluate(() => /wallet connection failed/i.test((globalThis as any).document.body.innerText || '')).catch(() => false);
}

/** Znacznik wyniku: portfel konta nie połączył się — publishSteps odświeża stronę i próbuje jeszcze raz. */
const WALLET_FAILED: CalloutOpenResult = { status: 'partial', message: 'fomo: „Wallet connection failed” — portfel konta nie połączył się ze stroną (po odświeżeniu też nie). Sprawdź w oknie.' };

/** Publikacja; gdy portfel konta nie połączył się ze stroną („Wallet connection failed”), odświeża stronę i próbuje raz jeszcze. */
async function publishSteps(page: Page, args: FomoCalloutArgs, confirmMs: number): Promise<CalloutOpenResult> {
  if (args.sellOnly) return sellOnlySteps(page);

  const first = await publishStepsOnce(page, args, confirmMs);
  if (first !== WALLET_FAILED) return first;
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => undefined);
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 15_000 }).catch(() => undefined);
  return publishStepsOnce(page, args, confirmMs);
}

/** Tylko sprzedaż (po czasie trzymania): strona tokena musi się wczytać, potem Sell → 100% → „Sell <TOKEN>”. */
async function sellOnlySteps(page: Page): Promise<CalloutOpenResult> {
  let loaded = false;
  for (const end = Date.now() + 15_000; !loaded && Date.now() < end; ) {
    loaded = (await hasPosition(page)) || !!(await findBuyButton(page)) || !!(await findExactButton(page, /^sell$/i));
    if (!loaded) await sleep(400);
  }
  if (!loaded) return { status: 'partial', message: 'strona tokena w fomo się nie wczytała (brak panelu Buy/Sell)' };
  const s = await sellAllOnPage(page);
  return s.sold ? { status: 'ready', message: `Po czasie trzymania ${s.note}.`, soldOnPage: true } : { status: 'partial', message: s.note };
}

async function publishStepsOnce(page: Page, args: FomoCalloutArgs, confirmMs: number): Promise<CalloutOpenResult> {
  // 0) strona tokena musi się wczytać: pole Thesis / karta pozycji / panel Buy
  let loaded = false;
  for (const end = Date.now() + 15_000; Date.now() < end; ) {
    if ((await hasPosition(page)) || (await findBuyButton(page))) {
      loaded = true;
      break;
    }
    await sleep(400);
  }
  if (!loaded) {
    return { status: 'partial', message: 'Strona tokena w fomo nie pokazała ani panelu „Buy”, ani pola Thesis (zły adres albo token nie jest na fomo). Sprawdź w oknie.' };
  }

  // 1) pozycja: Thesis da się napisać tylko mając token — bez pozycji kupujemy za `buyUsd`, dokładnie jeden raz
  let bought = false;
  // resztka pozycji (np. po sprzedaży spod poprzedniego Thesis) daje pole Thesis, ale wpis jest ukryty w feedzie —
  // poniżej progu widoczności dokupujemy (10.12: banditcat „opublikowany”, a na stronie go nie było)
  const hadPosition = await hasPosition(page);
  const heldUsd = hadPosition ? await positionUsd(page) : 0;
  // do dziennika: co bot widział przed decyzją o zakupie (czy dokupił przez spadek wartości, czy przez zły odczyt)
  const posNote = `[pozycja przed: ${!hadPosition ? "brak" : heldUsd === null ? "jest, wartość nieczytelna" : fmt(heldUsd)}] `;
  if (heldUsd !== null && heldUsd < FOMO_VISIBLE_POSITION_USD) {
    const max = await readMaxBuy(page);
    const cash = max === null ? await readCash(page) : null;
    const available = max ?? cash;
    // za mało na wylosowaną kwotę, ale wystarcza na dolną granicę zakresu — zniżamy zakup do tego, co jest (z 3% zapasu)
    if (available !== null && available < args.buyUsd && args.minBuyUsd && available * 0.97 >= args.minBuyUsd) {
      args = { ...args, buyUsd: Math.floor(available * 0.97 * 100) / 100 };
    }
    if (available !== null && available < args.buyUsd) {
      return {
        status: 'no_funds',
        message: `Konto nie ma pozycji w tym tokenie, a żeby napisać Thesis, trzeba ją otworzyć za ${fmt(args.buyUsd)}. Na koncie fomo jest ${fmt(available)} do wydania — wpłać środki („Deposit more”) i spróbuj ponownie.`,
      };
    }
    const buy = await findBuyButton(page);
    const amount = buy ? await findAmountInput(buy) : null;
    if (!buy || !amount) {
      return { status: 'partial', message: 'Konto nie ma pozycji w tym tokenie, a nie znalazłem panelu „Buy” z polem kwoty. Kup ręcznie za minimum $2 i napisz Thesis.' };
    }
    // zaznaczamy to, co już jest w polu (np. „0”), i wpisujemy kwotę w jego miejsce
    await focusField(amount);
    await amount.evaluate((el: any) => el.select?.());
    await page.keyboard.press('Backspace');
    await amount.type(String(args.buyUsd));
    await sleep(600);
    // fomo najpierw pobiera wycenę („Fetching quote…”) i do tego czasu przycisk jest nieaktywny — czekamy do 20 s
    // (10.12: przycisk sprawdzany w trakcie wyceny, zakup uznany za nieudany mimo $16,98 cash)
    for (const end = Date.now() + 20_000; /fetching|quote|loading|pobieram/i.test(await buttonText(buy)) && Date.now() < end; ) await sleep(500);
    // wycena bywa też pokazywana samym kręcącym się kółkiem w przycisku / polu kwoty, bez napisu (10.12, inthetrenches2:
    // „Buy Xanai” z kółkiem przy $16,83 cash → zakup uznany za nieudany) — czekamy, aż kółko zniknie (do 30 s)
    for (const end = Date.now() + 30_000; Date.now() < end && (await isDisabled(buy)) && (await quoteSpinner(page, buy)); ) await sleep(500);
    // po wpisaniu kwoty fomo zamienia „Buy …” na „Insufficient balance”, gdy na koncie jest za mało (sesja 54) —
    // to brak środków, nie błąd strony: auto-publikacja bierze wtedy inne konto
    if (/insufficient balance|niewystarczające saldo|not enough/i.test(await buttonText(buy))) {
      return {
        status: 'no_funds',
        message: `Konto nie ma pozycji w tym tokenie, a fomo pisze „Insufficient balance” przy zakupie za ${fmt(args.buyUsd)} — wpłać środki („Deposit more”) i spróbuj ponownie.`,
      };
    }
    // „Wallet connection failed. Refresh the page to try again.” (sesja 54) — portfel konta nie połączył się w tle;
    // wywołujący odświeża stronę i próbuje jeszcze raz
    if ((await isDisabled(buy)) && (await walletConnectionFailed(page))) return WALLET_FAILED;
    // „Warning: N issues — I understand the risks”: bez zaznaczenia fomo nie pozwala kupić (sesja 53)
    if ((await isDisabled(buy)) && !(await acceptRiskWarning(page, buy))) {
      if (await walletConnectionFailed(page)) return WALLET_FAILED;
      return {
        status: 'partial',
        message: `Wpisałem ${fmt(args.buyUsd)}, ale przycisk „Buy” jest nieaktywny — fomo nie przyjęło kwoty (saldo albo minimum) albo nie dało się zaznaczyć ostrzeżenia o ryzyku. Sprawdź w oknie.`,
      };
    }
    await clickElement(buy); // jedno kliknięcie (zapasowy sposób tylko, gdy pierwszy w ogóle się nie wykonał)
    bought = true;

    // czekamy na pozycję; okienko potwierdzenia (jeśli fomo je pokaże) klikamy raz
    let confirmed = false;
    let opened = false;
    for (const end = Date.now() + 75_000; Date.now() < end; ) {
      if (!confirmed && (await confirmDialogIfAny(page).catch(() => false))) confirmed = true;
      if (await hasPosition(page)) {
        opened = true;
        break;
      }
      await sleep(500);
    }
    if (!opened) {
      return {
        status: 'partial',
        message: `Kliknąłem „Buy” za ${fmt(args.buyUsd)}, ale pozycja się nie pojawiła. Nie kupuję drugi raz — sprawdź, czy zakup przeszedł, i napisz Thesis ręcznie.`,
      };
    }
  }

  // 2) Thesis: pole z „Visible to everyone” i przycisk „Post” (po zakupie pole może dociągać się chwilę). Gdy konto
  //    ma już Thesis w tym tokenie, fomo chowa pole i pokazuje pod wpisem „Add thesis” — wtedy klikamy go raz.
  let composer: ElementHandle | null = null;
  let addClicked = false;
  for (const end = Date.now() + 15_000; !composer && Date.now() < end; ) {
    composer = await findComposer(page);
    if (composer) break;
    if (!addClicked && (await clickAddThesis(page))) addClicked = true;
    await sleep(400);
  }
  const prefix = `${posNote}${bought ? `Kupiłem pozycję za ${fmt(args.buyUsd)}. ` : ''}`;
  if (!composer) {
    return { status: 'partial', message: `${prefix}Konto ma pozycję, ale nie znalazłem pola Thesis („Visible to everyone”). Napisz Thesis ręcznie (tekst jest w schowku).` };
  }
  const { field, post } = await composerParts(composer);
  if (!field || !post) {
    return { status: 'partial', message: `${prefix}Pole Thesis jest, ale nie znalazłem w nim pola tekstu albo przycisku „Post”. Dokończ ręcznie (tekst jest w schowku).` };
  }
  await focusField(field);
  await field.type(args.text);
  await sleep(300);
  if (await isDisabled(post)) {
    return { status: 'partial', message: `${prefix}Tekst jest wpisany, ale przycisk „Post” jest nieaktywny. Sprawdź w oknie (limit 3000 znaków).` };
  }
  await clickElement(post);

  // 3) sukces dopiero, gdy pole się wyczyści, a tekst pojawi się na stronie
  const snippet = args.text.replace(/\s+/g, ' ').trim().slice(0, 60);
  let cleared = false;
  // fomo pokazuje „Posting” (i „Cancel”), dopóki wysyła — wtedy czekamy dłużej, do 30 s ponad zwykły limit (sesja 54:
  // bot przestawał czekać w trakcie wysyłania i zgłaszał błąd, choć post wychodził chwilę później)
  const hardEnd = Date.now() + confirmMs + 30_000;
  for (let end = Date.now() + confirmMs; Date.now() < end; ) {
    if (!cleared && !(await fieldText(field))?.trim()) cleared = true;
    if (cleared && (await textVisibleOnPage(page, snippet).catch(() => false))) {
      const done = `${prefix}Thesis opublikowany — widać go na stronie tokena w fomo.`;
      // tryb sprzedaży na stronie: tylko gdy bot kupił TERAZ pod ten callout; „100%” zabiera też ewentualną resztkę
      // wcześniejszej pozycji (bot kupuje tylko, gdy była poniżej $10 — tak jak dziś sprzedaż na łańcuchu jej nie zostawia)
      if (bought && args.sellOnPage) {
        const s = await sellAllOnPage(page);
        return s.sold
          ? { status: 'ready', message: `${done} Po calloucie ${s.note}.`, bought, soldOnPage: true }
          : { status: 'ready', message: `${done} Sprzedaż na stronie nie wyszła (${s.note}) — sprzedaję na łańcuchu.`, bought };
      }
      return { status: 'ready', message: done, bought };
    }
    await sleep(400);
    if (Date.now() >= end - 500 && end < hardEnd && (await isPosting(page))) end = Math.min(hardEnd, end + 2000);
  }
  if (!cleared) {
    return { status: 'partial', message: `${prefix}Tekst jest wpisany, ale fomo go nie wysłało (pole dalej jest wypełnione). Kliknij „Post” ręcznie.` };
  }
  return { status: 'unconfirmed', message: `${prefix}Pole się wyczyściło, ale nie widzę Thesis na stronie — sprawdź w fomo, czy się pojawił.` };
}

export const FOMO_SITE: CalloutSite<FomoCalloutArgs> = {
  name: 'FOMO',
  defaultBaseUrl: 'https://fomo.family',
  homePath: '/',
  profileDirName: 'fomo-chrome',
  // nagłówek „Login”; na stronie tokena dla niezalogowanego jest też „Log in to buy …” (tekst zależy od tokena)
  loginLabels: ['Login', 'Log in', 'Log In', 'Sign in', 'Sign In', 'Zaloguj się', 'Zaloguj'],
  loadedSelector: 'header, [role="banner"], nav, main',
  // tylko zalogowany ma w nagłówku saldo („cash”) i „Deposit more”
  loggedInLabels: ['cash', 'Deposit more', 'Deposit'],
  tokenPath: (a) => `/tokens/${a.chain}/${a.tokenAddress}`,
  publishSteps,
  readAccount: async (page) => ({ cashUsd: await readCash(page) }),
  windowSize: '1400,950',
};

/** Przeglądarka jednego konta fomo (profil Chrome w `profileDir`). */
export class FomoCalloutBrowser extends SiteCalloutBrowser<FomoCalloutArgs> {
  constructor(profileDir: string, opts: SiteCalloutOptions = {}) {
    super(FOMO_SITE, profileDir, opts);
  }
}

/** Konta fomo wszystkich portfeli: data/fomo-chrome/<adres portfela>. */
export class FomoCalloutManager extends SiteCalloutManager<FomoCalloutArgs> {
  constructor(dataDir: string, opts: SiteCalloutOptions = {}) {
    super(FOMO_SITE, dataDir, opts);
  }
}

// ---------------------------------------------------------------------------
//  Endpointy API
// ---------------------------------------------------------------------------
const publishBody = z.object({
  address: z.string().trim().min(1, 'Wybierz konto FOMO (portfel), z którego ma pójść callout'),
  token: z.string().trim().min(1, 'Wklej adres tokena').max(300),
  text: z.string().trim().min(1, 'Tekst calloutu jest pusty').max(2000),
  /** sieć tokena z adresem 0x (BNB Chain, Base, Ethereum, Monad); dla Solany ignorowana */
  chain: z.enum(FOMO_EVM_CHAINS, { message: 'Nieznana sieć — wybierz BNB Chain, Base, Ethereum albo Monad' }).default('bnb'),
  buyUsd: z.coerce
    .number()
    .min(FOMO_MIN_BUY_USD, `Pozycja na fomo musi mieć co najmniej $${FOMO_MIN_BUY_USD} — mniejszej thesis nie widać w feedzie tokena`)
    .max(FOMO_MAX_BUY_USD, `Maksymalnie $${FOMO_MAX_BUY_USD} na jeden zakup z panelu`)
    .default(FOMO_MIN_BUY_USD),
});
const loginBody = z.object({ address: z.string().trim().min(1, 'Podaj adres portfela.') });

/** `rule`: reguły platformy z ustawień auto-calloutów — które portfele mogą publikować i minimum pozycji pod callout. */
export function registerFomoCalloutRoutes(
  app: FastifyInstance,
  fomo: FomoCalloutManager,
  hold: CalloutHoldDeps,
  rule?: (address: string) => { refused: string | null; minUsd: number; buyUsd: number },
  /** USDC pod zakup przez FOMO (z SOL konta) i zwrot reszty na SOL po calloucie */
  fund?: (walletId: number, buyUsd: number) => Promise<PlatformFunding | null>,
): void {
  // stan logowania (i saldo) fomo wszystkich portfeli — cykliczny poll z panelu, tylko odczyt, niczego nie klika
  app.get('/api/callout/fomo-login', async (req) => fomo.getAllStatuses(parseAddrsQuery(req.query)));

  // „Zaloguj” w kolumnie FOMO: okno Chrome tego konta do ręcznego logowania (Apple / Google)
  app.post('/api/callout/fomo-login', async (req) => {
    const r = loginBody.safeParse(req.body ?? {});
    if (!r.success) throw new UserError(r.error.issues[0]?.message ?? 'Błędne dane');
    return fomo.checkLogin(r.data.address, requestDisplay(req));
  });

  // „Otwórz okno”: okno zalogowanego profilu FOMO na ekranie osoby, która kliknęła (sprawdzenie konta, ręczny Thesis)
  app.post('/api/callout/fomo-window', async (req) => {
    const r = loginBody.safeParse(req.body ?? {});
    if (!r.success) throw new UserError(r.error.issues[0]?.message ?? 'Błędne dane');
    return fomo.openWindow(r.data.address, FOMO_SITE.homePath, requestDisplay(req));
  });

  app.post('/api/callout/fomo', async (req) => {
    const r = publishBody.safeParse(req.body ?? {});
    if (!r.success) throw new UserError(r.error.issues[0]?.message ?? 'Błędne dane');
    const target = resolveFomoToken(r.data.token, r.data.chain);
    const policy = rule?.(r.data.address);
    if (policy?.refused) throw new UserError(policy.refused);
    // FOMO kupuje pozycję samo (za USDC z konta), gdy bot nie może kupić z portfela — wtedy publikujemy i tak
    return withCalloutHold(hold, r.data.address, () => fomo.publish(r.data.address, { ...target, text: r.data.text, buyUsd: r.data.buyUsd }, requestDisplay(req)), {
      tokenAddress: target.tokenAddress,
      minUsd: policy?.minUsd,
      buyUsd: r.data.buyUsd,
      selfBuys: true,
      // po publikacji sprzedajemy pozycję kupioną pod ten callout (przez bota albo przez FOMO)
      sellAfter: true,
      chain: FOMO_SELL_CHAIN[target.chain],
      fundPlatformBuy: fund ? (walletId) => fund(walletId, r.data.buyUsd) : undefined,
    });
  });
}
