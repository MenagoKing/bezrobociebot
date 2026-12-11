import { encodeFunctionData, parseAbi, zeroAddress, type Hex } from 'viem';
import { PANCAKE_V2_ROUTER, WBNB } from './directSwap.ts';

/**
 * Wymiana na BNB Chain wprost przez pule PancakeSwap V2 i V3 (para z WBNB) — bez LI.FI: bez jego prowizji (~0,25%
 * od każdej wymiany), z mniejszym zużyciem gazu (~150 tys. zamiast ~650 tys.) i z minimalną ilością na wyjściu
 * liczoną z wyceny samej puli (ochrona przed poślizgiem i „kanapką”).
 *
 * Adresy: developer.pancake.xyz/contracts/v2/addresses i /v3/addresses (BSC mainnet, sprawdzone 11.12.2026).
 */
export const BSC_CHAIN_ID = 56;
export const PANCAKE_V2_FACTORY = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73' as Hex;
export const PANCAKE_V3_FACTORY = '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865' as Hex;
/** SwapRouter z v3-periphery (nie SmartRouter): ExactInputSingleParams z polem `deadline` */
export const PANCAKE_V3_ROUTER = '0x1b81D678ffb9C0263b24A97847620C99d213eB14' as Hex;
export const PANCAKE_V3_QUOTER = '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997' as Hex;
/** progi opłat pul V3 na PancakeSwap (0,01% / 0,05% / 0,25% / 1%) */
export const V3_FEE_TIERS = [100, 500, 2500, 10000] as const;
export { WBNB };

const V2_FACTORY_ABI = parseAbi(['function getPair(address tokenA, address tokenB) view returns (address pair)']);
const V2_ROUTER_ABI = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
  'function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
]);
const V3_FACTORY_ABI = parseAbi(['function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)']);
const V3_QUOTER_ABI = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
export const V3_ROUTER_ABI = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);

/** Minimum z klienta viem potrzebne do wyceny (w testach — atrapa). */
export interface PancakeReader {
  readContract(args: { address: Hex; abi: unknown; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
  simulateContract(args: { address: Hex; abi: unknown; functionName: string; args?: readonly unknown[] }): Promise<{ result: unknown }>;
}

export type PancakeRoute = { kind: 'v2' } | { kind: 'v3'; fee: number };

export interface PancakeQuote {
  route: PancakeRoute;
  tokenIn: Hex;
  tokenOut: Hex;
  amountIn: bigint;
  amountOut: bigint;
  /** wpływ na cenę (%), bez opłaty puli: porównanie z wyceną 1/1000 kwoty; 100 = nie dało się policzyć */
  impactPct: number;
}

export function routeLabel(r: PancakeRoute): string {
  return r.kind === 'v2' ? 'PancakeSwap V2' : `PancakeSwap V3 ${(r.fee / 10_000).toString()}%`;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Pule tokena z WBNB rzadko się zmieniają — lista na 10 min (mniej zapytań RPC przy każdej transakcji sesji). */
const POOLS_TTL_MS = 10 * 60_000;
const poolCache = new Map<string, { at: number; routes: PancakeRoute[] }>();

/** Dla testów: wyczyszczenie pamięci pul. */
export function clearPancakePoolCache(): void {
  poolCache.clear();
}

async function poolRoutes(r: PancakeReader, a: Hex, b: Hex, now: number): Promise<PancakeRoute[]> {
  const key = [a.toLowerCase(), b.toLowerCase()].sort().join(':');
  const hit = poolCache.get(key);
  if (hit && now - hit.at < POOLS_TTL_MS) return hit.routes;
  const exists = (addr: unknown) => typeof addr === 'string' && !same(addr, zeroAddress);
  const [pair, ...pools] = await Promise.all([
    r.readContract({ address: PANCAKE_V2_FACTORY, abi: V2_FACTORY_ABI, functionName: 'getPair', args: [a, b] }).catch(() => null),
    ...V3_FEE_TIERS.map((fee) => r.readContract({ address: PANCAKE_V3_FACTORY, abi: V3_FACTORY_ABI, functionName: 'getPool', args: [a, b, fee] }).catch(() => null)),
  ]);
  const routes: PancakeRoute[] = [];
  if (exists(pair)) routes.push({ kind: 'v2' });
  V3_FEE_TIERS.forEach((fee, i) => {
    if (exists(pools[i])) routes.push({ kind: 'v3', fee });
  });
  poolCache.set(key, { at: now, routes });
  return routes;
}

async function quoteOn(r: PancakeReader, route: PancakeRoute, tokenIn: Hex, tokenOut: Hex, amountIn: bigint): Promise<bigint> {
  if (route.kind === 'v2') {
    const amounts = (await r.readContract({ address: PANCAKE_V2_ROUTER, abi: V2_ROUTER_ABI, functionName: 'getAmountsOut', args: [amountIn, [tokenIn, tokenOut]] })) as readonly bigint[];
    return amounts[amounts.length - 1] ?? 0n;
  }
  const { result } = await r.simulateContract({
    address: PANCAKE_V3_QUOTER,
    abi: V3_QUOTER_ABI,
    functionName: 'quoteExactInputSingle',
    args: [{ tokenIn, tokenOut, amountIn, fee: route.fee, sqrtPriceLimitX96: 0n }],
  });
  return (result as readonly bigint[])[0] ?? 0n;
}

/** Wpływ na cenę (%) z kursu całej kwoty względem kursu 1/1000 kwoty (oba po opłacie puli — opłata się znosi). */
export function impactPct(amountIn: bigint, amountOut: bigint, probeIn: bigint, probeOut: bigint): number {
  if (!(probeOut > 0n) || !(amountIn > 0n) || !(probeIn > 0n)) return 100;
  // kurs pełny / kurs próbny = (out·probeIn) / (probeOut·in); liczone w 1e6, żeby nie stracić precyzji na bigint
  const ratio = Number((amountOut * probeIn * 1_000_000n) / (probeOut * amountIn)) / 1_000_000;
  return Math.max(0, Math.min(100, (1 - ratio) * 100));
}

/**
 * Najlepsza wycena w pulach PancakeSwap (V2 i V3 z każdym progiem opłat) dla pary tokenIn → tokenOut, gdzie jedną
 * stroną jest WBNB. null = żadna pula nie istnieje albo żadna nie dała wyceny.
 */
export async function bestPancakeQuote(r: PancakeReader, tokenIn: Hex, tokenOut: Hex, amountIn: bigint, now = Date.now()): Promise<PancakeQuote | null> {
  if (!(amountIn > 0n) || same(tokenIn, tokenOut)) return null;
  const routes = await poolRoutes(r, tokenIn, tokenOut, now);
  if (!routes.length) return null;
  const quotes = await Promise.all(
    routes.map(async (route) => {
      try {
        const out = await quoteOn(r, route, tokenIn, tokenOut, amountIn);
        return out > 0n ? { route, out } : null;
      } catch {
        return null; // pula bez płynności w tym kierunku albo za mała na tę kwotę
      }
    }),
  );
  const best = quotes.reduce<{ route: PancakeRoute; out: bigint } | null>((a, q) => (q && (!a || q.out > a.out) ? q : a), null);
  if (!best) return null;
  const probeIn = amountIn / 1000n > 0n ? amountIn / 1000n : 1n;
  const probeOut = await quoteOn(r, best.route, tokenIn, tokenOut, probeIn).catch(() => 0n);
  return { route: best.route, tokenIn, tokenOut, amountIn, amountOut: best.out, impactPct: impactPct(amountIn, best.out, probeIn, probeOut) };
}

/** Minimalna ilość na wyjściu: wycena minus dopuszczalny poślizg (w punktach bazowych). */
export function minOut(amountOut: bigint, slippageBps: number): bigint {
  const bps = BigInt(Math.max(0, Math.min(5000, Math.round(slippageBps))));
  return (amountOut * (10_000n - bps)) / 10_000n;
}

export interface PancakeTx {
  to: Hex;
  data: Hex;
  value: bigint;
  /** kontrakt, który musi mieć zgodę (approve) na token wejściowy; brak = wejściem jest BNB */
  spender: Hex | null;
}

const deadline = (now: number) => BigInt(Math.floor(now / 1000) + 120);

/**
 * Transakcja wymiany według wyceny. `nativeIn` — płacimy BNB (wejście WBNB w wycenie); `nativeOut` — chcemy BNB
 * (wyjście WBNB w wycenie, router je rozpakowuje). Odbiorcą jest zawsze `to` (portfel bota).
 */
export function buildPancakeSwap(q: PancakeQuote, o: { to: Hex; minOut: bigint; nativeIn: boolean; nativeOut: boolean; now?: number }): PancakeTx {
  const dl = deadline(o.now ?? Date.now());
  if (o.nativeIn && !same(q.tokenIn, WBNB)) throw new Error('Wymiana z BNB wymaga wyceny od WBNB');
  if (o.nativeOut && !same(q.tokenOut, WBNB)) throw new Error('Wymiana na BNB wymaga wyceny do WBNB');
  if (q.route.kind === 'v2') {
    const path = [q.tokenIn, q.tokenOut];
    if (o.nativeIn) {
      return { to: PANCAKE_V2_ROUTER, value: q.amountIn, spender: null, data: encodeFunctionData({ abi: V2_ROUTER_ABI, functionName: 'swapExactETHForTokensSupportingFeeOnTransferTokens', args: [o.minOut, path, o.to, dl] }) };
    }
    const fn = o.nativeOut ? 'swapExactTokensForETHSupportingFeeOnTransferTokens' : 'swapExactTokensForTokensSupportingFeeOnTransferTokens';
    return { to: PANCAKE_V2_ROUTER, value: 0n, spender: PANCAKE_V2_ROUTER, data: encodeFunctionData({ abi: V2_ROUTER_ABI, functionName: fn, args: [q.amountIn, o.minOut, path, o.to, dl] }) };
  }
  const params = {
    tokenIn: q.tokenIn,
    tokenOut: q.tokenOut,
    fee: q.route.fee,
    // na BNB: najpierw WBNB na router (adres 0 = router), potem unwrapWETH9 rozpakowuje i wysyła BNB do portfela
    recipient: o.nativeOut ? zeroAddress : o.to,
    deadline: dl,
    amountIn: q.amountIn,
    amountOutMinimum: o.minOut,
    sqrtPriceLimitX96: 0n,
  };
  const swap = encodeFunctionData({ abi: V3_ROUTER_ABI, functionName: 'exactInputSingle', args: [params] });
  const spender = o.nativeIn ? null : PANCAKE_V3_ROUTER;
  // BNB na wejściu: router sam opakowuje wartość transakcji w WBNB (wejście = dokładnie `value`, bez reszty)
  if (!o.nativeOut) return { to: PANCAKE_V3_ROUTER, value: o.nativeIn ? q.amountIn : 0n, spender, data: swap };
  const unwrap = encodeFunctionData({ abi: V3_ROUTER_ABI, functionName: 'unwrapWETH9', args: [o.minOut, o.to] });
  return { to: PANCAKE_V3_ROUTER, value: 0n, spender, data: encodeFunctionData({ abi: V3_ROUTER_ABI, functionName: 'multicall', args: [[swap, unwrap]] }) };
}
