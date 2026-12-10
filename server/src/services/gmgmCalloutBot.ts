import type { ElementHandle, Page } from 'puppeteer';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { UserError } from '../core/util.ts';
import { parseTokenInput } from '../market/provider.ts';
import { clickElement, focusField, requestDisplay, sleep, textVisibleOnPage, type CalloutOpenResult } from './pumpCalloutBrowser.ts';
import { withCalloutHold, type CalloutHoldDeps } from './calloutPositionGuard.ts';
import {
  SiteCalloutBrowser,
  SiteCalloutManager,
  fieldText,
  findFieldByHint,
  findSendButton,
  markVisibleFields,
  parseAddrsQuery,
  type CalloutSite,
  type SiteCalloutOptions,
  type SiteLoginState,
  type SiteLoginStatus,
} from './siteCalloutBrowser.ts';

// Callout na GMGN — mechanizm (konto na portfel, ręczne logowanie w oknie, potem tło) jest wspólny
// w siteCalloutBrowser.ts. Tu tylko to, co należy do GMGN: po zalogowaniu bot otwiera gmgn.ai/<sieć>/token/<adres>,
// klika „Callout” obok „Instant trade”, wpisuje tekst w pole „Add an update to your thesis” na dole panelu
// calloutów i wysyła go przyciskiem obok pola.

export const GMGN_CHAINS = ['sol', 'eth', 'bsc', 'base'] as const;
export type GmgnChain = (typeof GMGN_CHAINS)[number];
export type GmgnLoginState = SiteLoginState;
export type GmgnLoginStatus = SiteLoginStatus;
export type GmgnCalloutOptions = SiteCalloutOptions;
export interface GmgnCalloutArgs {
  tokenAddress: string;
  chain: GmgnChain;
  text: string;
}

/** Pole calloutu: „Add an update to your thesis” (z dopuszczeniem innych wersji językowych). */
const FIELD_PLACEHOLDER = /update|thesis|callout|aktualiz|teza|tez[eęy]/i;
const SEND_LABELS = ['Callout', 'Send', 'Post', 'Submit', 'Publish', 'Wyślij', 'Opublikuj'];

/**
 * Przycisk „Callout” obok „Instant trade”, który otwiera panel calloutów. Szukamy wyłącznie <button> (w menu jest też
 * LINK „Callout” do radaru) i wybieramy ten, którego otoczenie zawiera „Instant trade”; inaczej pierwszy, który nie
 * leży w okienku z polem tekstu (tam „Callout” to przycisk wysyłania).
 */
async function findCalloutToggle(page: Page): Promise<ElementHandle | null> {
  const handle = await page.evaluateHandle(() => {
    const doc: any = (globalThis as any).document;
    const buttons = [...doc.querySelectorAll('button')].filter(
      (b: any) => b.getClientRects().length > 0 && (b.textContent || '').replace(/\s+/g, ' ').trim() === 'Callout',
    ) as any[];
    // najmniejszy wspólny kontener z „Instant trade” (najkrótszy tekst) = przycisk z tego samego paska narzędzi;
    // samo „ma przodka z Instant trade” nie wystarcza, bo w końcu jest nim cała strona
    let best: any = null;
    let bestLen = Infinity;
    for (const b of buttons) {
      let el = b.parentElement;
      for (let i = 0; i < 6 && el; i++, el = el.parentElement) {
        const text = el.textContent || '';
        if (/instant trade/i.test(text)) {
          if (text.length < bestLen) {
            best = b;
            bestLen = text.length;
          }
          break;
        }
      }
    }
    if (best) return best;
    return buttons.find((b) => !b.parentElement?.parentElement?.querySelector('input, textarea, [contenteditable="true"]')) ?? null;
  });
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return null;
  }
  return el as ElementHandle;
}

async function publishSteps(page: Page, args: GmgnCalloutArgs, confirmMs: number): Promise<CalloutOpenResult> {
  // Pole bierzemy tylko takie, które pojawiło się PO kliknięciu „Callout” — górne „Make a callout” ma ten sam
  // placeholder i jest widoczne od początku. Przycisk działa jak przełącznik: jeśli panel był już otwarty, pierwsze
  // kliknięcie go zamyka, więc wtedy klikamy drugi raz.
  let field: ElementHandle | null = null;
  for (let attempt = 0; !field && attempt < 2; attempt++) {
    const toggle = await findCalloutToggle(page);
    if (!toggle) {
      return { status: 'partial', message: 'Nie znalazłem przycisku „Callout” obok „Instant trade” na stronie tokena. Okno GMGN jest otwarte — kliknij go ręcznie i wklej tekst (jest w schowku).' };
    }
    await markVisibleFields(page, FIELD_PLACEHOLDER);
    await clickElement(toggle);
    const end = Date.now() + (attempt === 0 ? 6000 : 8000);
    while (!field && Date.now() < end) {
      await sleep(300);
      field = await findFieldByHint(page, FIELD_PLACEHOLDER, true);
    }
  }
  if (!field) {
    return { status: 'partial', message: 'Panel calloutu na GMGN jest otwarty, ale nie znalazłem pola „Add an update to your thesis”. Wklej tekst ręcznie (jest w schowku).' };
  }

  await focusField(field);
  await field.type(args.text);
  await sleep(300);
  // strzałka wysyłania pojawia się dopiero po wpisaniu tekstu — czekamy na nią do 4 s
  let send = await findSendButton(field, SEND_LABELS);
  for (const end = Date.now() + 4000; !send && Date.now() < end; ) {
    await sleep(250);
    send = await findSendButton(field, SEND_LABELS);
  }
  // do komunikatu: co dokładnie bot kliknął (żeby przy niepowodzeniu było wiadomo, czy trafił w strzałkę wysyłania)
  const how = send
    ? `Kliknąłem: ${await send
        .evaluate((b: any) => {
          const t = (b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          return t ? `„${t.slice(0, 40)}”` : `ikonę (${b.tagName.toLowerCase()}${b.className && typeof b.className === 'string' ? '.' + b.className.split(/\s+/).slice(0, 2).join('.') : ''})`;
        })
        .catch(() => 'przycisk')} obok pola.`
    : 'Nie znalazłem przycisku wysyłania obok pola, więc nacisnąłem Enter.';
  if (send) await clickElement(send);
  else await page.keyboard.press('Enter');

  // sukces dopiero, gdy pole się wyczyści, a tekst pojawi się w panelu — samo kliknięcie niczego nie dowodzi
  const snippet = args.text.replace(/\s+/g, ' ').trim().slice(0, 60);
  const end = Date.now() + confirmMs;
  let cleared = false;
  while (Date.now() < end) {
    if (!cleared && !(await fieldText(field))?.trim()) cleared = true;
    if (cleared && (await textVisibleOnPage(page, snippet).catch(() => false))) {
      return { status: 'ready', message: 'Callout opublikowany — widać go na stronie tokena w GMGN.' };
    }
    await sleep(400);
  }
  if (!cleared) {
    return { status: 'partial', message: `Tekst jest wpisany, ale GMGN go nie wysłał (pole dalej jest wypełnione). ${how} Sprawdź okno Chrome i kliknij wysyłanie ręcznie.` };
  }
  return { status: 'unconfirmed', message: 'Pole się wyczyściło, ale nie widzę calloutu na stronie — sprawdź w GMGN, czy się pojawił.' };
}

export const GMGN_SITE: CalloutSite<GmgnCalloutArgs> = {
  name: 'GMGN',
  defaultBaseUrl: 'https://gmgn.ai',
  homePath: '/?chain=sol',
  profileDirName: 'gmgn-chrome',
  // nagłówek „Zaloguj się” (polska wersja) / „Log In”, panel handlu „Login GMGN”
  loginLabels: ['Zaloguj się', 'Log In', 'Log in', 'Login', 'Login GMGN', 'Sign in', 'Sign In'],
  loadedSelector: 'input[placeholder*="Search"], header, nav',
  tokenPath: (a) => `/${a.chain}/token/${a.tokenAddress}`,
  publishSteps,
  // GMGN pokazuje Cloudflare przeglądarce bez okna — w tle od razu ukryte zwykłe okno (bez ikony na pasku zadań)
  preferHiddenWindow: true,
};

/** Przeglądarka jednego konta GMGN (profil Chrome w `profileDir`). */
export class GmgnCalloutBrowser extends SiteCalloutBrowser<GmgnCalloutArgs> {
  constructor(profileDir: string, opts: GmgnCalloutOptions = {}) {
    super(GMGN_SITE, profileDir, opts);
  }
}

/** Konta GMGN wszystkich portfeli: data/gmgn-chrome/<adres portfela>. */
export class GmgnCalloutManager extends SiteCalloutManager<GmgnCalloutArgs> {
  constructor(dataDir: string, opts: GmgnCalloutOptions = {}) {
    super(GMGN_SITE, dataDir, opts);
  }
}

// ---------------------------------------------------------------------------
//  Endpointy API
// ---------------------------------------------------------------------------
const publishBody = z.object({
  address: z.string().trim().min(1, 'Wybierz konto GMGN (portfel), z którego ma pójść callout'),
  token: z.string().trim().min(1, 'Wklej adres tokena').max(300),
  chain: z.enum(GMGN_CHAINS).default('sol'),
  text: z.string().trim().min(1, 'Tekst calloutu jest pusty').max(2000),
});
const loginBody = z.object({ address: z.string().trim().min(1, 'Podaj adres portfela.') });

/**
 * `rule`: reguły platformy z ustawień auto-calloutów — które portfele mogą publikować i za ile kupić pozycję pod
 * callout (GMGN wymaga posiadania tokena za próg zależny od tokena).
 */
/** sieć GMGN → klucz sieci bota (sprzedaż pozycji spod calloutu poza sesją) */
const GMGN_SELL_CHAIN: Record<GmgnChain, string | null> = { sol: 'solana', bsc: 'bsc', base: 'base', eth: 'ethereum' };

export function registerGmgnCalloutRoutes(app: FastifyInstance, gmgn: GmgnCalloutManager, hold: CalloutHoldDeps, rule?: (address: string) => { refused: string | null; minUsd: number; buyUsd: number }): void {
  // stan logowania GMGN wszystkich portfeli (cykliczny poll z panelu — tylko odczyt, niczego nie klika)
  app.get('/api/callout/gmgn-login', async (req) => gmgn.getAllStatuses(parseAddrsQuery(req.query)));

  // „Zaloguj” w kolumnie GMGN: okno Chrome tego konta do ręcznego logowania
  app.post('/api/callout/gmgn-login', async (req) => {
    const r = loginBody.safeParse(req.body ?? {});
    if (!r.success) throw new UserError(r.error.issues[0]?.message ?? 'Błędne dane');
    return gmgn.checkLogin(r.data.address, requestDisplay(req));
  });

  // „Podłącz X”: okno zalogowanego profilu GMGN na ekranie osoby, która kliknęła — X podłącza się ręcznie
  // (w ustawieniach konta GMGN); okno zostaje, dopóki go nie zamknie
  app.post('/api/callout/gmgn-window', async (req) => {
    const r = loginBody.safeParse(req.body ?? {});
    if (!r.success) throw new UserError(r.error.issues[0]?.message ?? 'Błędne dane');
    return gmgn.openWindow(r.data.address, GMGN_SITE.homePath, requestDisplay(req));
  });

  app.post('/api/callout/gmgn', async (req) => {
    const r = publishBody.safeParse(req.body ?? {});
    if (!r.success) throw new UserError(r.error.issues[0]?.message ?? 'Błędne dane');
    // adres albo link (gmgn.ai/sol/token/…, pump.fun/coin/…, dexscreener…)
    const parsed = parseTokenInput(r.data.token);
    if (!parsed) throw new UserError('To nie wygląda na adres tokena ani link do niego.');
    const chain: GmgnChain = parsed.kind === 'solana' ? 'sol' : r.data.chain;
    if (parsed.kind === 'evm' && chain === 'sol') throw new UserError('To adres tokena EVM (0x…) — wybierz sieć: ETH, BSC albo Base.');
    const policy = rule?.(r.data.address);
    if (policy?.refused) throw new UserError(policy.refused);
    // GMGN wymaga posiadania tokena (próg zależny od tokena) — w sesji bot kupuje pod callout kwotę z zakresu ustawień
    return withCalloutHold(hold, r.data.address, () => gmgn.publish(r.data.address, { tokenAddress: parsed.address, chain, text: r.data.text }, requestDisplay(req)), {
      tokenAddress: parsed.address,
      minUsd: policy?.minUsd,
      buyUsd: policy?.buyUsd,
      // po publikacji sprzedajemy pozycję, którą bot kupił pod ten callout
      sellAfter: true,
      chain: GMGN_SELL_CHAIN[chain],
    });
  });
}
