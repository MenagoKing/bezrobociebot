import type { Repository } from '../db/repository.ts';
import type { Coordinator, OrderQueue } from '../engine/trading.ts';
import { isEvmAddress } from '../market/provider.ts';

/**
 * Sprzedaż tokenów kupionych pod callout przez SAMĄ stronę platformy (pump.fun „kup za”, FOMO za USDC z konta) —
 * poza księgą sesji, z portfela handlowego, za walutę natywną sieci.
 */
export interface PlatformSeller {
  /** saldo tokena na portfelu (jednostki surowe); null = nie da się sprawdzić ani sprzedać (np. handel live wyłączony) */
  balanceRaw(walletId: number, tokenAddress: string, chain: string): Promise<bigint | null>;
  /** sprzedaje `amountRaw` tokena; zwraca podpis / hash transakcji */
  sell(walletId: number, tokenAddress: string, chain: string, amountRaw: bigint): Promise<string>;
  /** saldo natywne portfela w USD (do policzenia, ile wróciło ze sprzedaży); null = nie da się odczytać */
  nativeUsd?(walletId: number, chain: string): Promise<number | null>;
}

export interface CalloutHoldDeps {
  repo: Repository;
  coordinator: Coordinator;
  queue: OrderQueue;
  /** sprzedaż tokenów kupionych przez stronę platformy (bez niej po calloucie sprzedajemy tylko pozycje bota) */
  platformSell?: PlatformSeller;
  /** testy: krótsze czekanie */
  waits?: { readyMs?: number; orderMs?: number; pollMs?: number; buyWaitMs?: number; buyPollMs?: number };
}

/** Wymagania platformy wobec pozycji przy calloucie. */
export interface CalloutHoldOpts {
  /** token calloutu — pozycję kupujemy tylko w tokenie bieżącej sesji */
  tokenAddress?: string | null;
  /** minimalna wartość pozycji (USD), z jaką platforma pozwala opublikować (pump.fun: $1); 0 = dowolna pozycja */
  minUsd?: number;
  /** kwota zakupu pod callout, gdy pozycji brak albo jest poniżej minimum */
  buyUsd?: number;
  /** platforma sama kupuje pozycję przy publikacji (FOMO: za USDC z konta) — gdy bot nie może kupić, publikujemy i tak */
  selfBuys?: boolean;
  /** false = callout nie wymaga pozycji (GMGN) — bez zakupu i bez blokady sprzedaży, publikacja od razu */
  needsPosition?: boolean;
  /**
   * Gdy callout widać na stronie, sprzedaj pozycję otwartą POD TEN callout (ręczny callout): zakup bota w sesji — zleceniem
   * sprzedaży w kolejce; tokeny kupione przez stronę platformy — przyrost salda tokena. Pozycji, którą portfel miał
   * już wcześniej, nie rusza.
   */
  sellAfter?: boolean;
  /** sieć tokena dla sprzedaży poza sesją: 'solana' albo klucz sieci EVM (np. 'bsc'); brak = Solana dla adresów Solany */
  chain?: string | null;
  /**
   * Gdy pozycję kupi strona platformy (FOMO za USDC): przygotowanie środków przed publikacją (SOL → USDC na zakup)
   * i zwrot niewydanej reszty po niej (USDC → SOL). Nie wołamy, gdy konto ma już token (strona nic nie kupi).
   */
  fundPlatformBuy?: (walletId: number) => Promise<PlatformFunding | null>;
}

/** Przygotowane środki pod zakup przez stronę platformy; `restore` oddaje niewydaną resztę. */
export interface PlatformFunding {
  note: string;
  /** po próbie publikacji; `status` = wynik publikacji (brak = przerwana błędem) — dopisek do komunikatu */
  restore: (status?: string) => Promise<string>;
  /**
   * Bot kupił już pozycję sam (pump.fun na tokenie z BNB: z portfela BNB konta, PancakeSwap) — strona ma na nią
   * poczekać, a nie kupować drugi raz (za SOL).
   */
  prefunded?: boolean;
}

/** Jak długo ponawiać zakup przy chwilowej blokadzie (saldo w trakcie odświeżania) i czekać na jego wykonanie. */
const READY_WAIT_MS = 60_000;
const ORDER_WAIT_MS = 120_000;
const POLL_MS = 1_000;
/** blokada sprzedaży wygasa sama po 90 s — przy dłuższym zakupie i publikacji odnawiamy ją co tyle */
const HOLD_RENEW_MS = 30_000;
/**
 * Zakup przez stronę platformy (pump.fun, FOMO) potwierdza strona, a saldo czytamy z węzła RPC, który może być chwilę
 * do tyłu — gdy strona zgłosiła zakup, a przyrostu jeszcze nie widać, sprawdzamy saldo ponownie przez tyle ms.
 */
export const PLATFORM_BUY_WAIT_MS = 15_000;
export const PLATFORM_BUY_POLL_MS = 1_500;
/** pozycję spod calloutu sprzedajemy dopiero, gdy callout widać na stronie (`ready`) — nie przy `unconfirmed` */
const PUBLISHED = new Set(['ready']);

type NoPosition = { status: 'no_position'; message: string };
const noPosition = (message: string): NoPosition => ({ status: 'no_position', message });

/** Id portfela handlowego (do `Position.walletId`) dla adresu z panelu calloutów, albo null, gdy nie znaleziono. */
export function walletIdForAddress(repo: Repository, address: string): number | null {
  const kind = isEvmAddress(address) ? 'evm' : 'solana';
  return repo.findTradingWalletByAddress(kind, address)?.id ?? null;
}

/** Czy ten portfel ma TERAZ otwartą pozycję w bieżącej sesji handlowej. */
export function hasOpenPosition(deps: CalloutHoldDeps, walletId: number): boolean {
  const session = deps.coordinator.activeSession();
  if (!session) return false;
  return deps.repo.listOpenPositions(session.id).some((p) => p.walletId === walletId);
}

const sameToken = (a: string, b: string) => (isEvmAddress(a) ? a.toLowerCase() === b.toLowerCase() : a === b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Zakup pod callout na portfelu i czekanie na jego wykonanie. Chwilowa blokada (saldo któregoś portfela w trakcie
 * odświeżania) — ponawiamy do `READY_WAIT_MS`. Zwraca null (pozycja jest) albo powód niepowodzenia.
 */
async function openPositionForCallout(deps: CalloutHoldDeps, walletId: number, buyUsd: number): Promise<{ failed: string | null; positionIds: number[] }> {
  const { coordinator, repo } = deps;
  const openIds = () => {
    const session = coordinator.activeSession();
    return session ? repo.listOpenPositions(session.id).filter((p) => p.walletId === walletId).map((p) => p.id) : [];
  };
  const before = new Set(openIds());
  const fail = (failed: string) => ({ failed, positionIds: [] });
  const readyMs = deps.waits?.readyMs ?? READY_WAIT_MS;
  const orderMs = deps.waits?.orderMs ?? ORDER_WAIT_MS;
  const pollMs = deps.waits?.pollMs ?? POLL_MS;
  let orderId: number | null = null;
  const readyEnd = Date.now() + readyMs;
  while (orderId === null) {
    try {
      orderId = coordinator.calloutBuy(walletId, buyUsd).id;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!coordinator.calloutBuyBlocker() || Date.now() >= readyEnd) return fail(reason);
      await sleep(pollMs);
    }
  }
  const end = Date.now() + orderMs;
  for (;;) {
    const o = repo.getOrder(orderId);
    if (o?.status === 'filled') return hasOpenPosition(deps, walletId) ? { failed: null, positionIds: openIds().filter((id) => !before.has(id)) } : fail('zakup wykonany, ale pozycji już nie ma');
    if (!o || o.status === 'failed' || o.status === 'cancelled') return fail(`zlecenie #${orderId}: ${o?.error ?? o?.status ?? 'zniknęło'}`);
    if (Date.now() >= end) return fail(`zlecenie #${orderId} nie wykonało się w ${Math.round(orderMs / 1000)} s`);
    await sleep(pollMs);
  }
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Saldo tokena do porównania przed/po publikacji; null = nie da się sprawdzić (wtedy nic nie sprzedajemy). */
export async function platformBalance(seller: PlatformSeller | undefined, walletId: number, token: string, chain: string): Promise<bigint | null> {
  try {
    return (await seller?.balanceRaw(walletId, token, chain)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Sprzedaż tokenów, które przy publikacji kupiła strona platformy (przyrost salda); zwraca dopisek do komunikatu.
 * `bought` — strona zgłosiła zakup: gdy przyrostu jeszcze nie widać, czekamy na niego do `waitMs` i — jeśli dalej go
 * nie ma — mówimy o tym (wcześniej nic się nie działo i tokeny zostawały bez słowa).
 */
/** Odstępy między ponownymi próbami sprzedaży tokenów spod calloutu (po odrzuconej transakcji). */
export const SELL_RETRY_DELAYS_MS = [4_000, 10_000, 20_000];

export async function sellPlatformBuy(
  seller: PlatformSeller,
  walletId: number,
  token: string,
  chain: string,
  before: bigint,
  bought = false,
  waits: { waitMs?: number; pollMs?: number } = {},
): Promise<string> {
  let after = await platformBalance(seller, walletId, token, chain);
  const end = Date.now() + (waits.waitMs ?? PLATFORM_BUY_WAIT_MS);
  while (bought && (after === null || after <= before) && Date.now() < end) {
    await sleep(waits.pollMs ?? PLATFORM_BUY_POLL_MS);
    after = await platformBalance(seller, walletId, token, chain);
  }
  if (after === null) return ' Nie sprawdziłem salda tokena — jeśli platforma kupiła pozycję, sprzedaj ją ręcznie.';
  if (after <= before) {
    return bought ? ` Strona kupiła pozycję, ale nie widzę jej na portfelu (sprawdzałem ${Math.round((waits.waitMs ?? PLATFORM_BUY_WAIT_MS) / 1000)} s) — sprawdź saldo i sprzedaj ręcznie.` : '';
  }
  // 11.12: odrzucona sprzedaż (revert, wygasła trasa) zostawiała pozycję na spadającym tokenie — ponawiamy kilka razy,
  // za każdym razem sprzedając aktualny przyrost salda ponad stan sprzed calloutu
  const v0 = seller.nativeUsd ? await seller.nativeUsd(walletId, chain).catch(() => null) : null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < SELL_RETRY_DELAYS_MS.length + 1; attempt++) {
    if (attempt > 0) {
      await sleep(SELL_RETRY_DELAYS_MS[attempt - 1]!);
      const now = await platformBalance(seller, walletId, token, chain);
      if (now === null) continue;
      if (now <= before) return ' Tokeny spod calloutu zniknęły z portfela przed ponowną sprzedażą (sprzedane gdzie indziej?).';
      after = now;
    }
    try {
      const tx = await seller.sell(walletId, token, chain, after - before);
      let got = '';
      if (v0 !== null && seller.nativeUsd) {
        const v1 = await seller.nativeUsd(walletId, chain).catch(() => null);
        if (v1 !== null) got = ` — wróciło ok. $${(v1 - v0).toFixed(2)}`;
      }
      const retry = attempt > 0 ? ` (za ${attempt + 1}. próbą)` : '';
      return ` Sprzedałem tokeny kupione pod callout (${tx.slice(0, 10)}…)${retry}${got}.`;
    } catch (err) {
      lastErr = err;
    }
  }
  return ` Nie udało się sprzedać tokenów kupionych pod callout: ${errText(lastErr)} — sprzedaj je ręcznie. Próbowałem ${SELL_RETRY_DELAYS_MS.length + 1} razy.`;
}


/** Zlecenia sprzedaży pozycji bota otwartych pod callout (te, które jeszcze są otwarte); zwraca dopisek do komunikatu. */
function sellBotPositions(deps: CalloutHoldDeps, positionIds: number[]): string {
  const orders: number[] = [];
  const failed: string[] = [];
  for (const id of positionIds) {
    try {
      const o = deps.coordinator.calloutSell(id);
      if (o) orders.push(o.id);
    } catch (err) {
      failed.push(errText(err));
    }
  }
  if (orders.length) return ` Pozycja spod calloutu poszła do sprzedaży (zlecenie ${orders.map((id) => `#${id}`).join(', ')}).`;
  if (failed.length) return ` Nie sprzedałem pozycji spod calloutu: ${failed[0]}.`;
  return '';
}

/**
 * Publikuje callout z adresu w tokenie bieżącej sesji. Najpierw blokuje sprzedaż z tego portfela (na czas zakupu
 * i publikacji), a gdy portfel nie ma pozycji albo ma mniejszą niż wymaga platforma — SAM ją kupuje i czeka na
 * wykonanie. Wcześniej odmawiał („portfel akurat nie ma otwartej pozycji”), a panel czekał, aż silnik przypadkiem coś
 * na nim kupi. Blokadę zwalnia zawsze (sukces i błąd).
 *
 * Z `sellAfter` (ręczne callouty) po potwierdzonej publikacji (callout widać na stronie) sprzedaje pozycję otwartą pod ten callout: zakup bota —
 * zleceniem w kolejce sesji, tokeny kupione przez stronę platformy — przyrost salda (`platformSell`).
 */
export async function withCalloutHold<T extends { status: string; message: string; bought?: boolean }>(
  deps: CalloutHoldDeps,
  address: string,
  run: () => Promise<T>,
  opts: CalloutHoldOpts = {},
): Promise<T | NoPosition> {
  const walletId = walletIdForAddress(deps.repo, address);
  if (walletId === null) return noPosition('To konto nie jest portfelem handlowym bota (Konta → Portfele handlowe).');
  const token = opts.tokenAddress ?? null;
  const chain = opts.chain !== undefined ? opts.chain : token && !isEvmAddress(token) ? 'solana' : null;
  // sprzedaż tokenów kupionych przez stronę platformy: saldo przed publikacją, po niej sprzedajemy przyrost
  const trackPlatform = !!(opts.sellAfter && deps.platformSell && token && chain);
  const buyWaits = { waitMs: deps.waits?.buyWaitMs, pollMs: deps.waits?.buyPollMs };
  // strona kupi pozycję tylko, gdy konto nie ma tokena — wtedy przygotowujemy jej środki (FOMO: USDC z SOL konta)
  const fundIfBuying = async (before: bigint | null): Promise<PlatformFunding | null> => {
    if (!opts.fundPlatformBuy || (before !== null && before > 0n)) return null;
    try {
      return await opts.fundPlatformBuy(walletId);
    } catch (err) {
      return { note: ` Nie przygotowałem środków na zakup: ${errText(err)}.`, restore: async () => '' };
    }
  };
  // poza handlem bota (brak sesji, inny token, portfel spoza sesji) pozycję przy publikacji kupuje strona platformy
  const runTracked = async (): Promise<T> => {
    const before = trackPlatform ? await platformBalance(deps.platformSell, walletId, token!, chain!) : null;
    const funding = await fundIfBuying(before);
    const result = await run();
    let note = funding?.note ?? '';
    if (before !== null && PUBLISHED.has(result.status)) note += await sellPlatformBuy(deps.platformSell!, walletId, token!, chain!, before, !!result.bought, buyWaits);
    // niewydane USDC wraca na SOL; przy calloucie do dokończenia ręcznie zostaje na zakup
    if (funding && result.status !== 'partial') note += await funding.restore();
    else if (funding?.note && result.status === 'partial') note += ' USDC zostaje na koncie do dokończenia calloutu.';
    return note ? { ...result, message: `${result.message}${note}` } : result;
  };
  // GMGN: callout bez pozycji — nic nie kupujemy i nie blokujemy (wcześniej bot próbował kupić, a portfele GMGN mają
  // zwykle 0 SOL, więc callout kończył się odmową)
  if (opts.needsPosition === false) return run();
  const session = deps.coordinator.activeSession();
  const running = !!session && session.status === 'running';
  const sameAsSession = !opts.tokenAddress || (!!session && sameToken(opts.tokenAddress, session.tokenAddress));
  // Bot handluje tym portfelem w tym tokenie tylko w działającej sesji, na jej tokenie i jej portfelach (sieć, poziom).
  // W pozostałych przypadkach (brak sesji i wklejony CA, inny token, portfel spoza sesji — np. premium w sesji
  // zwykłych) bot nic nie kupuje ani nie blokuje: pozycję przy publikacji kupuje strona platformy (pump.fun za
  // „kup za”, FOMO za USDC z konta). Wcześniej takie callouty były odrzucane.
  if (!running || !sameAsSession || !deps.coordinator.sessionWalletIds().has(walletId)) return runTracked();

  const release = deps.queue.holdForCallout(walletId);
  const renew = setInterval(() => deps.queue.holdForCallout(walletId), HOLD_RENEW_MS);
  let botPositions: number[] = [];
  try {
    if (deps.coordinator.isSellingNow(walletId)) return noPosition('Pozycja tego portfela właśnie się sprzedaje — spróbuj za chwilę albo wybierz inne konto.');
    const min = opts.minUsd ?? 0;
    const value = deps.coordinator.positionValueUsd(walletId);
    const needsBuy = value === 0 || (value !== null && value < min);
    let platformMayBuy = false;
    if (needsBuy && session?.status === 'running') {
      const { failed, positionIds } = await openPositionForCallout(deps, walletId, Math.max(min, opts.buyUsd ?? 0));
      if (failed && !opts.selfBuys) return noPosition(`Nie udało się otworzyć pozycji pod callout: ${failed}`);
      botPositions = positionIds;
      platformMayBuy = !!failed; // bot nie kupił — FOMO kupi przy publikacji samo
    }
    if (!opts.sellAfter) return await run();
    // sprzedaż po publikacji dopiero po zwolnieniu blokady (blokada wstrzymuje sprzedaże z portfela)
    const before = platformMayBuy && trackPlatform ? await platformBalance(deps.platformSell, walletId, token!, chain!) : null;
    const funding = platformMayBuy ? await fundIfBuying(before) : null;
    const published = await run();
    let note = funding?.note ?? '';
    if (PUBLISHED.has(published.status) && (botPositions.length || before !== null)) {
      clearInterval(renew);
      release();
      note += sellBotPositions(deps, botPositions);
      if (before !== null) note += await sellPlatformBuy(deps.platformSell!, walletId, token!, chain!, before, !!published.bought, buyWaits);
    }
    if (funding && published.status !== 'partial') note += await funding.restore();
    return note ? { ...published, message: `${published.message}${note}` } : published;
  } finally {
    clearInterval(renew);
    release();
  }
}
