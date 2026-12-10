import { errorMessage, fetchJson, RetryableError } from '../core/util.ts';

/** Po HTTP 429 z LI.FI: do tej chwili nowe zakupy nie pytają o wycenę — limit zostaje na sprzedaż otwartych pozycji. */
let rateLimitedUntil = 0;
const RATE_LIMIT_PAUSE_MS = 120_000;
/** Ile ms zostało do końca pauzy zakupów po HTTP 429 (0 = brak pauzy). */
export function lifiRateLimitedMs(now = Date.now()): number {
  return Math.max(0, rateLimitedUntil - now);
}

export interface LifiQuote {
  tool?: string;
  estimate: { toAmount: string; toAmountMin: string; approvalAddress: string };
  transactionRequest: { to: string; data: string; value?: string; gasLimit?: string; chainId: number; from?: string };
}

/** Wycena swapu w obrębie jednej sieci (LI.FI zwraca gotową transakcję do podpisu). */
export async function lifiQuote(
  baseUrl: string,
  apiKey: string | null,
  p: { chainId: number; fromToken: string; toToken: string; amount: bigint; from: string; slippage: number },
): Promise<LifiQuote> {
  const q = new URLSearchParams({
    fromChain: String(p.chainId),
    toChain: String(p.chainId),
    fromToken: p.fromToken,
    toToken: p.toToken,
    fromAmount: p.amount.toString(),
    fromAddress: p.from,
    slippage: String(p.slippage),
    allowPriceImpact: 'true',
  });
  try {
    return await fetchJson<LifiQuote>(`${baseUrl.replace(/\/$/, '')}/quote?${q}`, {
      headers: apiKey ? { 'x-lifi-api-key': apiKey } : {},
      timeoutMs: 20_000,
    });
  } catch (err) {
    const msg = errorMessage(err);
    const impact = /Price impact of ([\d.]+)%/.exec(msg);
    if (impact) throw new Error(`LI.FI: brak trasy — zamiana straciłaby ${Number(impact[1]).toFixed(0)}% wartości (token prawie bez płynności)`);
    if (/No available quotes/.test(msg)) throw new Error('LI.FI: brak dostępnej trasy wymiany dla tego tokena');
    if (!/HTTP 429/.test(msg)) throw err;
    rateLimitedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
    throw new RetryableError(
      apiKey
        ? 'LI.FI: limit zapytań klucza API (HTTP 429) — za dużo transakcji na minutę'
        : 'LI.FI: limit zapytań bez klucza API (HTTP 429, 200 zapytań na 2 h z jednego IP) — dodaj darmowy klucz LI.FI w Konta → Sekrety',
    );
  }
}

/** Identyfikator Solany w LI.FI. */
export const LIFI_SOLANA_CHAIN = '1151111081099710';

/**
 * Wycena przelewu między sieciami: waluta natywna sieci EVM → token na Solanie (np. BNB → USDC), wysyłany na
 * `toAddress` (adres Solany). Transakcję podpisuje się w sieci źródłowej.
 */
export async function lifiBridgeQuote(
  baseUrl: string,
  apiKey: string | null,
  p: { chainId: number; fromToken: string; toToken: string; amount: bigint; from: string; toAddress: string; slippage: number },
): Promise<LifiQuote> {
  const q = new URLSearchParams({
    fromChain: String(p.chainId),
    toChain: LIFI_SOLANA_CHAIN,
    fromToken: p.fromToken,
    toToken: p.toToken,
    fromAmount: p.amount.toString(),
    fromAddress: p.from,
    toAddress: p.toAddress,
    slippage: String(p.slippage),
  });
  try {
    return await fetchJson<LifiQuote>(`${baseUrl.replace(/\/$/, '')}/quote?${q}`, {
      headers: apiKey ? { 'x-lifi-api-key': apiKey } : {},
      timeoutMs: 30_000,
    });
  } catch (err) {
    const msg = errorMessage(err);
    if (/No available quotes/.test(msg)) throw new Error('LI.FI: brak trasy przelewu na Solanę (kwota może być za mała)');
    if (/HTTP 429/.test(msg)) throw new Error('LI.FI: limit zapytań (HTTP 429) — przelew na Solanę nie wyszedł');
    throw err;
  }
}

/** Czy błąd z `lifiQuote` to brak trasy (price impact za duży / brak płynności) — wtedy warto spróbować zamiany wprost przez DEX. */
export function isNoRouteError(err: unknown): boolean {
  return /brak (dostępnej )?trasy/i.test(errorMessage(err));
}

/**
 * Kontrola wyceny przed podpisem: właściwa sieć i nadawca, dokładnie zamierzona kwota waluty natywnej,
 * kontrakt docelowy (i ewentualny approve) z allowlisty, niezerowa minimalna ilość na wyjściu.
 */
export function checkQuote(
  q: LifiQuote,
  o: { chainId: number; from: string; expectValue: bigint; allowlist: string[]; needsApproval: boolean },
): void {
  const tx = q.transactionRequest;
  const lc = (v: string) => v.toLowerCase();
  if (!tx?.to || !tx.data) throw new Error('Wycena bez transakcji do podpisu');
  if (Number(tx.chainId) !== o.chainId) throw new Error(`Transakcja dla innej sieci (${tx.chainId} ≠ ${o.chainId})`);
  if (tx.from && lc(tx.from) !== lc(o.from)) throw new Error('Transakcja przygotowana dla innego portfela');
  if (BigInt(tx.value ?? '0') !== o.expectValue) throw new Error('Kwota transakcji różni się od zamierzonej — odrzucono');
  const allow = o.allowlist.map(lc);
  if (allow.length && !allow.includes(lc(tx.to))) throw new Error(`Kontrakt ${tx.to} spoza allowlisty sieci — odrzucono`);
  if (o.needsApproval) {
    const spender = q.estimate.approvalAddress;
    if (!spender) throw new Error('Brak adresu do zatwierdzenia tokena');
    if (lc(spender) !== lc(tx.to) && !(allow.length && allow.includes(lc(spender)))) {
      throw new Error(`Approve dla ${spender} spoza allowlisty — odrzucono`);
    }
  }
  if (!(BigInt(q.estimate.toAmountMin ?? '0') > 0n)) throw new Error('Wycena z zerową minimalną ilością — odrzucono');
}
