import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { formatZodError } from '../config/schema.ts';
import { UserError } from '../core/util.ts';
import { logger } from '../core/logger.ts';
import { WSOL_MINT } from '../market/provider.ts';
import type { ParsedTokenBalance, ParsedTransaction } from '../solana/rpc.ts';
import type { PlatformFunding } from './calloutPositionGuard.ts';

// FOMO płaci tylko z „cash” = USDC na adresie Solany konta. Portfele handlowe FOMO to te same adresy (klucze z FOMO),
// więc SOL leżący na nich zamieniamy na USDC przez Jupitera — tą samą drogą, którą handluje bot.
//  - ręcznie: przycisk w panelu (Konta → FOMO), po jednym portfelu;
//  - pod callout: gdy FOMO ma samo kupić pozycję, bot zamienia na USDC tyle SOL, ile trzeba na ten zakup, a po
//    calloucie resztę tego USDC zamienia z powrotem na SOL — na koncie zostaje SOL do handlu bota, USDC jest tylko
//    na chwilę zakupu (tokeny spod calloutu i tak sprzedajemy na SOL).

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
/** SOL↔USDC to płynna para — wąski poślizg (0,5%), a nie ustawienie bota dla memecoinów. */
export const USDC_SWAP_SLIPPAGE_BPS = 50;
/** Poniżej tej kwoty zamiana nie ma sensu (opłaty i konto tokena zjadłyby większość). */
export const MIN_SWAP_LAMPORTS = 2_000_000n; // 0,002 SOL
export const DEFAULT_KEEP_SOL = 0.01;
export const MIN_KEEP_SOL = 0.005; // opłaty sieci + konto USDC (ok. 0,002 SOL) + zapas
/** zapas USDC ponad kwotę zakupu (opłata FOMO, ruch kursu) — niewydana część i tak wraca na SOL */
export const FUND_BUFFER_PCT = 6;
/** reszty USDC mniejszej niż 0,10 USDC nie zamieniamy z powrotem (opłaty) */
export const MIN_RESTORE_USDC_RAW = 100_000n;

/** Ile lamportów zamienić: wszystko ponad zostawiany zapas; 0, gdy zostałoby za mało do zamiany. */
export function swapAmountLamports(balanceLamports: bigint, keepLamports: bigint): bigint {
  const amount = balanceLamports - keepLamports;
  return amount >= MIN_SWAP_LAMPORTS ? amount : 0n;
}

/** Zmiana salda tokena `mint` właściciela w tej transakcji (z metadanych), w jednostkach surowych. */
function tokenDelta(tx: ParsedTransaction, owner: string, mint: string): bigint {
  const sum = (list: ParsedTokenBalance[] | undefined) => (list ?? []).filter((b) => b.mint === mint && b.owner === owner).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
  return sum(tx.meta?.postTokenBalances) - sum(tx.meta?.preTokenBalances);
}

/** Ile USDC przybyło na portfelu w tej transakcji (z metadanych). */
export function usdcReceived(tx: ParsedTransaction, owner: string): number {
  return Number(tokenDelta(tx, owner, USDC_MINT)) / 1e6;
}

export interface FomoUsdcResult {
  walletId: number;
  address: string;
  status: 'done' | 'skipped';
  solIn: number;
  usdcOut: number | null;
  signature: string | null;
  message: string;
}


export interface FomoUsdcDeps {
  liveEnabled: boolean;
  liveSessionActive: () => boolean;
  /** portfel handlowy + jego platforma (z kont) */
  findWallet: (walletId: number) => { id: number; kind: string; address: string; label: string; source: string | null } | null;
  balanceLamports: (address: string) => Promise<number>;
  swap: (walletId: number, inputMint: string, outputMint: string, amountRaw: bigint, slippageBps: number) => Promise<{ signature: string; owner: string; tx: ParsedTransaction }>;
  /** pod callout: portfel Solany konta FOMO, do którego należy portfel (BNB → portfel Solany o tej samej nazwie); null = brak */
  cashWalletFor?: (walletId: number) => { id: number; address: string; label: string } | null;
  /** pod callout: saldo USDC adresu (jednostki surowe, 6 miejsc) */
  usdcBalanceRaw?: (address: string) => Promise<bigint>;
  /** pod callout: kurs SOL w USD (0 = nieznany) */
  solUsd?: () => number;
  /**
   * pod callout, gdy na Solanie brakuje: portfel BNB tego samego konta FOMO (ta sama nazwa) z saldem i kursem BNB —
   * brakującą kwotę przelewamy z niego przez LI.FI jako USDC na adres Solany konta. null = brak takiego portfela.
   */
  evmFunding?: (walletId: number) => Promise<{ id: number; label: string; balanceWei: bigint; nativeUsd: number } | null>;
  bridgeToSolanaUsdc?: (evmWalletId: number, wei: bigint, solAddress: string) => Promise<{ hash: string }>;
  /** ile maksymalnie czekać, aż USDC z przelewu dotrze na Solanę (testy: krócej) */
  bridgeWaitMs?: number;
}

/** zapas BNB na gaz zostawiany na portfelu przy przelewie na Solanę */
const KEEP_BNB_WEI = 1_000_000_000_000_000n; // 0,001 BNB
/** zapas kwoty przelewu (opłaty mostu, poślizg) */
const BRIDGE_BUFFER_PCT = 8;

const fmtSol = (lamports: bigint) => (Number(lamports) / 1e9).toFixed(4);
const fmtUsdc = (raw: bigint) => (Number(raw) / 1e6).toFixed(2);
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class FomoUsdcSwapper {
  private busy = false;
  /** portfele z trwającą zamianą pod callout (równoległe callouty na różnych kontach się nie blokują) */
  private funding = new Set<number>();
  private readonly deps: FomoUsdcDeps;
  constructor(deps: FomoUsdcDeps) {
    this.deps = deps;
  }

  async swapWallet(walletId: number, keepSol: number): Promise<FomoUsdcResult> {
    const d = this.deps;
    if (!d.liveEnabled) throw new UserError('Handel prawdziwymi środkami jest wyłączony na serwerze (LIVE_TRADING_ENABLED) — zamiana niemożliwa.');
    if (d.liveSessionActive()) throw new UserError('Najpierw zakończ sesję live — bot używa teraz portfeli.', 409);
    const w = d.findWallet(walletId);
    if (!w) throw new UserError('Nie ma takiego portfela', 404);
    if (w.kind !== 'solana' || w.source !== 'fomo') throw new UserError('Zamiana na USDC jest tylko dla portfeli Solany kont FOMO.');
    if (!(keepSol >= MIN_KEEP_SOL)) throw new UserError(`Zostaw na portfelu co najmniej ${MIN_KEEP_SOL} SOL na opłaty sieci.`);
    if (this.busy) throw new UserError('Trwa już inna zamiana — poczekaj na jej koniec.', 409);
    this.busy = true;
    try {
      const balance = BigInt(await d.balanceLamports(w.address));
      const amount = swapAmountLamports(balance, BigInt(Math.round(keepSol * 1e9)));
      if (amount === 0n) {
        return { walletId, address: w.address, status: 'skipped', solIn: 0, usdcOut: null, signature: null, message: `${w.label}: za mało SOL do zamiany (${(Number(balance) / 1e9).toFixed(4)} SOL, zostaje ${keepSol} SOL).` };
      }
      const { signature, owner, tx } = await d.swap(walletId, WSOL_MINT, USDC_MINT, amount, USDC_SWAP_SLIPPAGE_BPS);
      const solIn = Number(amount) / 1e9;
      const usdcOut = usdcReceived(tx, owner);
      logger.info({ walletId, address: w.address, solIn, usdcOut, signature }, 'zamiana SOL→USDC (FOMO cash)');
      return { walletId, address: w.address, status: 'done', solIn, usdcOut, signature, message: `${w.label}: ${solIn.toFixed(4)} SOL → ${usdcOut.toFixed(2)} USDC` };
    } finally {
      this.busy = false;
    }
  }

  /**
   * Pod zakup przez FOMO za `buyUsd`: gdy cash (USDC) konta nie wystarcza, zamienia na USDC tyle SOL, ile brakuje
   * (z zapasem `FUND_BUFFER_PCT`), zostawiając `DEFAULT_KEEP_SOL` na opłaty. Zwraca null, gdy nic nie trzeba robić
   * (cash wystarcza, brak portfela Solany konta, handel live wyłączony). Za mało SOL — dopisek, bez zamiany (FOMO
   * zgłosi brak środków). `restore` po calloucie zamienia z powrotem na SOL to, co z dodanego USDC zostało.
   */
  async fundBuy(walletId: number, buyUsd: number, minUsd = buyUsd): Promise<PlatformFunding | null> {
    const d = this.deps;
    if (!d.liveEnabled || !d.cashWalletFor || !d.usdcBalanceRaw || !(buyUsd > 0)) return null;
    const w = d.cashWalletFor(walletId);
    if (!w || this.funding.has(w.id)) return null;
    this.funding.add(w.id);
    try {
      const usdc = await d.usdcBalanceRaw(w.address);
      const need = BigInt(Math.ceil(buyUsd * (1 + FUND_BUFFER_PCT / 100) * 1e6)) - usdc;
      if (need <= 0n) return null;
      const solUsd = d.solUsd?.() ?? 0;
      if (!(solUsd > 0)) return { note: ' Nie znam kursu SOL — nie zamieniłem SOL na USDC pod zakup w FOMO.', restore: async () => '' };
      const lamports = BigInt(Math.ceil((Number(need) / 1e6 / solUsd) * 1e9 * 1.01));
      const balance = BigInt(await d.balanceLamports(w.address));
      const keep = BigInt(Math.round(DEFAULT_KEEP_SOL * 1e9));
      if (balance - keep < lamports) {
        // za mało SOL — najpierw próbujemy dosłać brakujące USDC z portfela BNB tego konta (LI.FI, między sieciami)
        const minNeed = BigInt(Math.ceil(minUsd * (1 + FUND_BUFFER_PCT / 100) * 1e6)) - usdc;
        const bridged = await this.bridgeFromBnb(walletId, w, usdc, need, minNeed);
        if (bridged) return bridged;
        // w dolarach — same SOL nie mówiły, ile brakuje do kwoty zakupu
        const usd = (l: bigint) => `$${((Number(l) / 1e9) * solUsd).toFixed(2)}`;
        const cash = usdc > 0n ? ` i $${fmtUsdc(usdc)} cash` : '';
        return {
          note: ` Na koncie jest ${fmtSol(balance)} SOL (≈ ${usd(balance)})${cash} — za mało na zakup za $${buyUsd.toFixed(2)} w FOMO (z opłatami potrzeba ok. ${fmtSol(lamports + keep)} SOL ≈ ${usd(lamports + keep)}). Doładuj konto o ok. ${fmtSol(lamports + keep - balance)} SOL.`,
          restore: async () => '',
        };
      }
      const { signature, owner, tx } = await d.swap(w.id, WSOL_MINT, USDC_MINT, lamports < MIN_SWAP_LAMPORTS ? MIN_SWAP_LAMPORTS : lamports, USDC_SWAP_SLIPPAGE_BPS);
      const added = tokenDelta(tx, owner, USDC_MINT);
      logger.info({ walletId: w.id, sol: fmtSol(lamports), usdc: fmtUsdc(added), signature }, 'SOL→USDC pod zakup FOMO (callout)');
      return {
        note: ` Zamieniłem ${fmtSol(lamports)} SOL na ${fmtUsdc(added)} USDC pod zakup w FOMO.`,
        restore: () => this.restoreCash(w, added),
      };
    } catch (err) {
      return { note: ` Nie udało się zamienić SOL na USDC pod zakup w FOMO: ${errText(err)}.`, restore: async () => '' };
    } finally {
      this.funding.delete(w.id);
    }
  }

  /**
   * Brakujące `need` USDC (surowe) z portfela BNB tego samego konta: BNB → USDC na adres Solany konta przez LI.FI,
   * potem czekanie, aż USDC dotrze. null = nie ma z czego (brak portfela BNB / za mało BNB / brak zależności) —
   * wtedy zostaje zwykły komunikat o braku SOL. Dosłanego USDC nie zamieniamy potem na SOL (zostaje jako cash FOMO).
   */
  private async bridgeFromBnb(walletId: number, sol: { id: number; address: string; label: string }, usdcBefore: bigint, need: bigint, minNeed: bigint = need): Promise<PlatformFunding | null> {
    const d = this.deps;
    if (!d.evmFunding || !d.bridgeToSolanaUsdc || !d.usdcBalanceRaw) return null;
    const evm = await d.evmFunding(walletId).catch(() => null);
    if (!evm || !(evm.nativeUsd > 0)) return null;
    let needUsd = (Number(need) / 1e6) * (1 + BRIDGE_BUFFER_PCT / 100);
    // portfel BNB nie ma na pełną kwotę (górna granica zakresu), ale ma na dolną — wysyłamy tyle, ile jest;
    // FOMO kupi wtedy za mniej (zakup zniżany do dostępnego cash, nie niżej niż dolna granica)
    const spendableUsd = (Number(evm.balanceWei - KEEP_BNB_WEI) / 1e18) * evm.nativeUsd;
    const minUsdNeed = (Number(minNeed > 0n ? minNeed : 0n) / 1e6) * (1 + BRIDGE_BUFFER_PCT / 100);
    if (spendableUsd < needUsd && spendableUsd >= Math.max(minUsdNeed, 3)) needUsd = spendableUsd * 0.99;
    const sendUsd = Math.max(needUsd, 3); // mosty mają minimum — mniej niż ok. $3 zwykle nie przechodzi
    const wei = BigInt(Math.ceil((sendUsd / evm.nativeUsd) * 1e18));
    if (evm.balanceWei - KEEP_BNB_WEI < wei) {
      const have = ((Number(evm.balanceWei) / 1e18) * evm.nativeUsd).toFixed(2);
      return { note: ` Za mało SOL, a na portfelu BNB ${evm.label} jest tylko ok. $${have} — za mało, żeby dosłać $${sendUsd.toFixed(2)} USDC na Solanę.`, restore: async () => '' };
    }
    let hash: string;
    try {
      ({ hash } = await d.bridgeToSolanaUsdc(evm.id, wei, sol.address));
    } catch (err) {
      return { note: ` Za mało SOL, a przelew BNB → USDC (Solana) z portfela ${evm.label} nie wyszedł: ${errText(err)}.`, restore: async () => '' };
    }
    logger.info({ walletId, evmWalletId: evm.id, bnb: (Number(wei) / 1e18).toFixed(5), usd: sendUsd.toFixed(2), hash }, 'BNB→USDC(Solana) pod zakup FOMO (callout)');
    const target = usdcBefore + (sendUsd < (Number(need) / 1e6) ? minNeed : need);
    for (const end = Date.now() + (d.bridgeWaitMs ?? 300_000); Date.now() < end; ) {
      await new Promise((r) => setTimeout(r, 5000));
      const now = await d.usdcBalanceRaw(sol.address).catch(() => 0n);
      if (now >= target) {
        return { note: ` Przelałem ${(Number(wei) / 1e18).toFixed(5)} BNB (≈ $${sendUsd.toFixed(2)}) z portfela BNB na USDC na Solanie pod zakup w FOMO.`, restore: async () => '' };
      }
    }
    return {
      note: ` Wysłałem ${(Number(wei) / 1e18).toFixed(5)} BNB z portfela BNB na USDC na Solanie (tx ${hash}), ale USDC jeszcze nie dotarło — spróbuj ponownie za kilka minut.`,
      restore: async () => '',
    };
  }

  /** Niewydana część USDC dodanego pod zakup (najwyżej `added`) — z powrotem na SOL. */
  private async restoreCash(w: { id: number; address: string; label: string }, added: bigint): Promise<string> {
    const d = this.deps;
    try {
      const usdc = await d.usdcBalanceRaw!(w.address);
      const amount = usdc < added ? usdc : added;
      if (amount < MIN_RESTORE_USDC_RAW) return '';
      const { signature } = await d.swap(w.id, USDC_MINT, WSOL_MINT, amount, USDC_SWAP_SLIPPAGE_BPS);
      logger.info({ walletId: w.id, usdc: fmtUsdc(amount), signature }, 'USDC→SOL po calloucie FOMO (reszta)');
      return ` Resztę ${fmtUsdc(amount)} USDC zamieniłem z powrotem na SOL.`;
    } catch (err) {
      return ` Nie udało się zamienić reszty USDC z powrotem na SOL: ${errText(err)} — zrób to ręcznie.`;
    }
  }
}

const body = z.object({ keepSol: z.number().min(0).max(10).default(DEFAULT_KEEP_SOL) });

export function registerFomoUsdcRoutes(app: FastifyInstance, swapper: FomoUsdcSwapper): void {
  app.post('/api/account/fomo-usdc/:walletId', async (req) => {
    const walletId = Number((req.params as { walletId: string }).walletId);
    if (!Number.isInteger(walletId) || walletId <= 0) throw new UserError('Nieprawidłowy portfel');
    const parsed = body.safeParse(req.body ?? {});
    if (!parsed.success) throw new UserError(formatZodError(parsed.error));
    return swapper.swapWallet(walletId, parsed.data.keepSol);
  });
}
