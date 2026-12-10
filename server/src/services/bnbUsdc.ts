import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { formatZodError } from '../config/schema.ts';
import { UserError } from '../core/util.ts';
import { logger } from '../core/logger.ts';

// BNB → USDC na BNB Chain (na tym samym portfelu BNB) — pump.fun przyjmuje USDC przy zakupie tokenów z BNB.
// Uruchamia człowiek przyciskiem w Kontach, po jednym portfelu; ta sama droga co transakcje bota (LI.FI).

/** USDC na BNB Chain (Binance-Peg, 18 miejsc). */
export const BSC_USDC = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
export const BNB_CHAIN = 'bsc';
export const DEFAULT_KEEP_BNB = 0.001;
export const MIN_KEEP_BNB = 0.0005; // gaz na zamianę i kolejne transakcje
const MIN_SWAP_WEI = 200_000_000_000_000n; // 0,0002 BNB — mniej nie ma sensu (opłaty)

export interface BnbUsdcResult {
  walletId: number;
  status: 'done' | 'skipped';
  bnbIn: number;
  usdcOut: number | null;
  hash: string | null;
  message: string;
}

export interface BnbUsdcDeps {
  liveEnabled: boolean;
  liveSessionActive: () => boolean;
  findWallet: (walletId: number) => { id: number; kind: string; address: string; label: string } | null;
  balanceWei: (address: string) => Promise<bigint>;
  swap: (walletId: number, wei: bigint) => Promise<{ hash: string; received: bigint }>;
  /** portfel Solany tego samego konta (ta sama nazwa) — adresat BNB → SOL */
  pairedSolana?: (walletId: number) => { id: number; address: string; label: string } | null;
  /** BNB → SOL na adres Solany przez LI.FI; toAmountMin w lamportach */
  bridgeSol?: (walletId: number, wei: bigint, solAddress: string) => Promise<{ hash: string; toAmountMin: bigint }>;
}

export interface BnbSolResult {
  walletId: number;
  status: 'done' | 'skipped';
  bnbIn: number;
  solOutMin: number | null;
  to: string | null;
  hash: string | null;
  message: string;
}

const MIN_BRIDGE_WEI = 5_000_000_000_000_000n; // 0,005 BNB (~$2) — mosty mają minimum ok. $2–3

export class BnbUsdcSwapper {
  private busy = false;
  private readonly d: BnbUsdcDeps;
  constructor(deps: BnbUsdcDeps) {
    this.d = deps;
  }

  async swapWallet(walletId: number, keepBnb: number): Promise<BnbUsdcResult> {
    const d = this.d;
    if (!d.liveEnabled) throw new UserError('Handel prawdziwymi środkami jest wyłączony na serwerze (LIVE_TRADING_ENABLED) — zamiana niemożliwa.');
    if (d.liveSessionActive()) throw new UserError('Najpierw zakończ sesję live — bot używa teraz portfeli.', 409);
    const w = d.findWallet(walletId);
    if (!w) throw new UserError('Nie ma takiego portfela', 404);
    if (w.kind !== 'evm') throw new UserError('Zamiana BNB → USDC jest tylko dla portfeli BNB.');
    if (!(keepBnb >= MIN_KEEP_BNB)) throw new UserError(`Zostaw na portfelu co najmniej ${MIN_KEEP_BNB} BNB na opłaty.`);
    if (this.busy) throw new UserError('Trwa już inna zamiana — poczekaj na jej koniec.', 409);
    this.busy = true;
    try {
      const balance = await d.balanceWei(w.address);
      const amount = balance - BigInt(Math.round(keepBnb * 1e18));
      if (amount < MIN_SWAP_WEI) {
        return { walletId, status: 'skipped', bnbIn: 0, usdcOut: null, hash: null, message: `${w.label}: za mało BNB do zamiany (${(Number(balance) / 1e18).toFixed(5)} BNB, zostaje ${keepBnb}).` };
      }
      const { hash, received } = await d.swap(walletId, amount);
      const bnbIn = Number(amount) / 1e18;
      const usdcOut = Number(received) / 1e18;
      logger.info({ walletId, bnbIn, usdcOut, hash }, 'zamiana BNB→USDC (BNB Chain)');
      return { walletId, status: 'done', bnbIn, usdcOut, hash, message: `${w.label}: ${bnbIn.toFixed(5)} BNB → ${usdcOut.toFixed(2)} USDC` };
    } finally {
      this.busy = false;
    }
  }

  /** BNB z portfela BNB konta → SOL na portfel Solany tego samego konta (pump.fun płaci SOL-em). Uruchamia człowiek. */
  async bridgeToSol(walletId: number, keepBnb: number): Promise<BnbSolResult> {
    const d = this.d;
    if (!d.liveEnabled) throw new UserError('Handel prawdziwymi środkami jest wyłączony na serwerze (LIVE_TRADING_ENABLED) — zamiana niemożliwa.');
    if (d.liveSessionActive()) throw new UserError('Najpierw zakończ sesję live — bot używa teraz portfeli.', 409);
    if (!d.pairedSolana || !d.bridgeSol) throw new UserError('Przelew BNB → SOL jest niedostępny');
    const w = d.findWallet(walletId);
    if (!w) throw new UserError('Nie ma takiego portfela', 404);
    if (w.kind !== 'evm') throw new UserError('Zamiana BNB → SOL jest tylko dla portfeli BNB.');
    if (!(keepBnb >= MIN_KEEP_BNB)) throw new UserError(`Zostaw na portfelu co najmniej ${MIN_KEEP_BNB} BNB na opłaty.`);
    const sol = d.pairedSolana(walletId);
    if (!sol) return { walletId, status: 'skipped', bnbIn: 0, solOutMin: null, to: null, hash: null, message: `${w.label}: brak portfela Solany o tej nazwie` };
    if (this.busy) throw new UserError('Trwa już inna zamiana — poczekaj na jej koniec.', 409);
    this.busy = true;
    try {
      const balance = await d.balanceWei(w.address);
      const amount = balance - BigInt(Math.round(keepBnb * 1e18));
      if (amount < MIN_BRIDGE_WEI) {
        return { walletId, status: 'skipped', bnbIn: 0, solOutMin: null, to: sol.address, hash: null, message: `${w.label}: za mało BNB na most (${(Number(balance) / 1e18).toFixed(5)} BNB, min. 0,005 + ${keepBnb} na gaz).` };
      }
      const { hash, toAmountMin } = await d.bridgeSol(walletId, amount, sol.address);
      const bnbIn = Number(amount) / 1e18;
      const solOutMin = Number(toAmountMin) / 1e9;
      logger.info({ walletId, to: sol.address, bnbIn, solOutMin, hash }, 'BNB→SOL (pump.fun, przycisk w Kontach)');
      return { walletId, status: 'done', bnbIn, solOutMin, to: sol.address, hash, message: `${w.label}: ${bnbIn.toFixed(5)} BNB → min. ${solOutMin.toFixed(4)} SOL` };
    } finally {
      this.busy = false;
    }
  }
}

const body = z.object({ keepBnb: z.number().min(0).max(10).default(DEFAULT_KEEP_BNB) });

export function registerBnbUsdcRoutes(app: FastifyInstance, swapper: BnbUsdcSwapper): void {
  app.post('/api/account/bnb-usdc/:walletId', async (req) => {
    const walletId = Number((req.params as { walletId: string }).walletId);
    if (!Number.isInteger(walletId) || walletId <= 0) throw new UserError('Nieprawidłowy portfel');
    const parsed = body.safeParse(req.body ?? {});
    if (!parsed.success) throw new UserError(formatZodError(parsed.error));
    return swapper.swapWallet(walletId, parsed.data.keepBnb);
  });
  app.post('/api/account/bnb-sol/:walletId', async (req) => {
    const walletId = Number((req.params as { walletId: string }).walletId);
    if (!Number.isInteger(walletId) || walletId <= 0) throw new UserError('Nieprawidłowy portfel');
    const parsed = body.safeParse(req.body ?? {});
    if (!parsed.success) throw new UserError(formatZodError(parsed.error));
    return swapper.bridgeToSol(walletId, parsed.data.keepBnb);
  });
}
