import { encodeFunctionData, keccak256, type Hex, type PrivateKeyAccount, type TransactionReceipt } from 'viem';
import type { Order, Position, TxMeta } from '../../../shared/types.ts';
import type { ChainRegistry } from '../chains/chainRegistry.ts';
import type { SettingsService } from '../config/settingsService.ts';
import { logger } from '../core/logger.ts';
import { errorMessage, sleep } from '../core/util.ts';
import { ERC20_ABI, type EvmClients } from '../evm/evmClients.ts';
import { buildDirectBuyTx, buildDirectSellTx, PANCAKE_V2_ROUTER } from '../evm/directSwap.ts';
import { checkQuote, isNoRouteError, lifiBridgeQuote, lifiQuote, lifiRateLimitedMs, type LifiQuote } from '../evm/lifi.ts';
import { BSC_CHAIN_ID, bestPancakeQuote, buildPancakeSwap, minOut, routeLabel, WBNB, type PancakeReader } from '../evm/pancake.ts';
import { EVM_NATIVE } from '../market/provider.ts';
import { NoTokensError, NotExecutedError, UncertainExecutionError, type ExecContext, type ExecHooks, type Executor, type Fill } from './executor.ts';

/** Węzeł RPC odrzucił zapytanie limitem (HTTP 429 / „exceeds defined limit” / RPS) — nic nie zostało wykonane. */
export function isRpcRateLimit(err: unknown): boolean {
  return /status: 429|HTTP 429|exceeds defined limit|RPS limit|too many requests|rate limit/i.test(errorMessage(err));
}

/** Najwyżej tyle transakcji (kupno/sprzedaż) naraz na jedną sieć — start sesji puszczał kilkadziesiąt i węzeł odpowiadał 429. */
export const EVM_MAX_CONCURRENT = 3;
const RATE_LIMIT_RETRIES = 5;

class Limiter {
  private active = 0;
  private waiting: (() => void)[] = [];
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

/** Opłaty transakcji EVM: EIP-1559 albo starszy gasPrice. */
type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { gasPrice: bigint };

const maxBig = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));

/**
 * Opłaty transakcji zastępczej: węzły przyjmują zamiennik tylko z opłatami wyższymi o ≥10% od oryginału, więc
 * podbijamy o 30% (+20 pkt proc. przy każdej kolejnej próbie) i nigdy poniżej bieżących stawek sieci.
 */
export function replacementFees(orig: Partial<{ maxFeePerGas: bigint | null; maxPriorityFeePerGas: bigint | null; gasPrice: bigint | null }> | null, current: Fees, attempt = 0): Fees {
  const pct = 130n + 20n * BigInt(attempt);
  const bump = (x: bigint) => (x * pct) / 100n + 1n;
  if (orig?.maxFeePerGas != null && orig.maxPriorityFeePerGas != null) {
    const curMax = 'maxFeePerGas' in current ? current.maxFeePerGas : current.gasPrice;
    const curPrio = 'maxPriorityFeePerGas' in current ? current.maxPriorityFeePerGas : 0n;
    const maxPriorityFeePerGas = maxBig(bump(orig.maxPriorityFeePerGas), curPrio);
    return { maxFeePerGas: maxBig(bump(orig.maxFeePerGas), curMax, maxPriorityFeePerGas), maxPriorityFeePerGas };
  }
  if (orig?.gasPrice != null) {
    const cur = 'gasPrice' in current ? current.gasPrice : current.maxFeePerGas;
    return { gasPrice: maxBig(bump(orig.gasPrice), cur) };
  }
  // oryginału nie znamy (węzeł go nie ma) — bieżące stawki z dużym zapasem
  if ('gasPrice' in current) return { gasPrice: current.gasPrice * 2n + 1n };
  const maxPriorityFeePerGas = current.maxPriorityFeePerGas * 2n + 1n;
  return { maxFeePerGas: maxBig(current.maxFeePerGas * 2n, maxPriorityFeePerGas), maxPriorityFeePerGas };
}

/** Koszt gazu z potwierdzenia (dla sieci OP-stack doliczana jest opłata L1, jeśli RPC ją zwraca). */
export function receiptGasCost(r: TransactionReceipt): bigint {
  const l1 = (r as unknown as { l1Fee?: bigint | string | null }).l1Fee;
  return r.gasUsed * r.effectiveGasPrice + (l1 === undefined || l1 === null ? 0n : BigInt(l1));
}

/**
 * Faktyczne kwoty transakcji z różnic sald portfela (waluta natywna i token) przed i po bloku transakcji.
 * Uwzględnia podatki od transferu, zwroty i dokładny koszt gazu.
 */
export function computeEvmFill(p: {
  side: 'buy' | 'sell';
  nativeBefore: bigint;
  nativeAfter: bigint;
  tokenBefore: bigint;
  tokenAfter: bigint;
  gasCostWei: bigint;
  extraGasWei: bigint;
  decimals: number;
  txHash: string;
}): Fill {
  const toNative = (w: bigint) => Number(w) / 1e18;
  const scale = 10 ** p.decimals;
  const networkFeeSol = toNative(p.gasCostWei + p.extraGasWei);
  if (p.side === 'buy') {
    const raw = p.tokenAfter - p.tokenBefore;
    if (raw <= 0n) throw new Error('Transakcja kupna nie zwiększyła salda tokena');
    const valueSol = toNative(p.nativeBefore - p.nativeAfter - p.gasCostWei);
    const amount = Number(raw) / scale;
    return { amount, decimals: p.decimals, valueSol, feeSol: 0, networkFeeSol, rentSol: 0, priceSol: valueSol / amount, marketPriceSol: valueSol / amount, txSignature: p.txHash };
  }
  const raw = p.tokenBefore - p.tokenAfter;
  if (raw <= 0n) throw new Error('Transakcja sprzedaży nie zmniejszyła salda tokena');
  const valueSol = toNative(p.nativeAfter - p.nativeBefore + p.gasCostWei);
  const amount = Number(raw) / scale;
  return { amount, decimals: p.decimals, valueSol, feeSol: 0, networkFeeSol, rentSol: 0, priceSol: valueSol / amount, marketPriceSol: valueSol / amount, txSignature: p.txHash };
}

function isNetworkError(err: unknown): boolean {
  const hit = (x: unknown) => ['HttpRequestError', 'TimeoutError'].includes((x as { name?: string } | null)?.name ?? '');
  const e = err as { message?: string; walk?: (fn: (x: unknown) => boolean) => unknown } | null;
  if (hit(e)) return true;
  if (typeof e?.walk === 'function' && e.walk(hit)) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(e?.message ?? '');
}

type Balances = { native: bigint; token: bigint };

/**
 * Wpływ na cenę w puli PancakeSwap (%), do którego wymieniamy wprost bez pytania LI.FI. Powyżej — pytamy też LI.FI
 * (może znać głębszą pulę albo trasę przez inny token) i bierzemy lepszą wycenę.
 */
export const DIRECT_ONLY_MAX_IMPACT_PCT = 2;
/** Wymiana wprost wygrywa z LI.FI, gdy daje co najmniej 99,8% jego wyceny (mniej gazu: ~150 tys. zamiast ~650 tys.). */
const DIRECT_TOLERANCE_PERMILLE = 998n;

/** Gotowa transakcja wymiany. `fallback` — co wysłać zamiast niej, gdy symulacja wymiany wprost się nie powiedzie. */
interface SwapPlan {
  to: Hex;
  data: Hex;
  value: bigint;
  gas?: bigint;
  /** kontrakt, który potrzebuje zgody (approve) na token wejściowy; null = wejściem jest waluta natywna */
  spender: Hex | null;
  /** skąd trasa: „PancakeSwap V3 0.25%”, „LI.FI (pancakeswap)”, „PancakeSwap V2 bez minimum” */
  via: string;
  /** wymiana wprost — przed wysłaniem sprawdzamy ją symulacją (np. podatek tokena większy niż poślizg → odrzuci) */
  direct: boolean;
  fallback?: () => Promise<SwapPlan>;
}

type QuoteFn = typeof lifiQuote;

/**
 * Wykonanie na sieciach EVM: wycena LI.FI → kontrola (sieć, kwota, allowlista kontraktów) → lokalny podpis (viem)
 * → wysyłka → potwierdzenie → odczyt faktycznych kwot z sald. Sprzedaż zatwierdza (approve) dokładnie sprzedawaną
 * ilość tokena, nigdy nieograniczoną. Klucz prywatny nie opuszcza procesu.
 */
export class EvmExecutor implements Executor {
  readonly mode = 'live' as const;
  private decimalsCache = new Map<string, number>();
  private registry: ChainRegistry;
  private clients: EvmClients;
  private settings: SettingsService;
  private getAccount: (walletId: number) => PrivateKeyAccount;
  private lifiApiKey: () => string | null;
  private lifi: QuoteFn;
  private timing: { receiptMs: number; cancelWaitMs: number; pollMs: number };
  /** ile transakcji zastępczych wysłano już dla danego nonce (`chain:adres:nonce`) — każda kolejna z wyższą opłatą */
  private cancelAttempts = new Map<string, number>();
  private limiters = new Map<string, Limiter>();

  /** Kolejka na sieć + ponawianie po limicie węzła (429): odczekanie 2, 4, 8… s i ponowienie całej operacji. */
  private async limited<T>(chain: string, what: string, fn: () => Promise<T>): Promise<T> {
    let lim = this.limiters.get(chain);
    if (!lim) this.limiters.set(chain, (lim = new Limiter(EVM_MAX_CONCURRENT)));
    return lim.run(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (err) {
          if (!isRpcRateLimit(err) || attempt >= RATE_LIMIT_RETRIES) throw err;
          const wait = 2000 * 2 ** attempt + Math.floor(Math.random() * 1000);
          logger.warn({ chain, what, attempt: attempt + 1, waitMs: wait }, 'EVM: limit węzła RPC (429) — ponawiam');
          await sleep(wait);
        }
      }
    });
  }

  constructor(deps: {
    registry: ChainRegistry;
    clients: EvmClients;
    settings: SettingsService;
    getAccount: (walletId: number) => PrivateKeyAccount;
    lifiApiKey: () => string | null;
    /** testy: atrapa wyceny LI.FI */
    lifiQuote?: QuoteFn;
    /** czasy oczekiwania (testy): na potwierdzenie, na rozstrzygnięcie po wysłaniu zamiennika, odstęp sprawdzeń */
    timing?: { receiptMs: number; cancelWaitMs: number; pollMs: number };
  }) {
    this.registry = deps.registry;
    this.clients = deps.clients;
    this.settings = deps.settings;
    this.getAccount = deps.getAccount;
    this.lifiApiKey = deps.lifiApiKey;
    this.lifi = deps.lifiQuote ?? lifiQuote;
    this.timing = deps.timing ?? { receiptMs: 90_000, cancelWaitMs: 60_000, pollMs: 2_000 };
  }

  private async decimals(chain: string, token: Hex): Promise<number> {
    const key = `${chain}:${token.toLowerCase()}`;
    const hit = this.decimalsCache.get(key);
    if (hit !== undefined) return hit;
    const d = Number(await this.clients.public(chain).readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }));
    this.decimalsCache.set(key, d);
    return d;
  }

  private async balances(chain: string, owner: Hex, token: Hex, blockNumber?: bigint): Promise<Balances> {
    const pub = this.clients.public(chain);
    const [native, tok] = await Promise.all([
      pub.getBalance({ address: owner, blockNumber }),
      pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [owner], blockNumber }),
    ]);
    return { native, token: tok as bigint };
  }

  /**
   * Podpis, wysyłka i potwierdzenie. Bez potwierdzenia w `receiptMs` transakcja nie jest zostawiana „w zawieszeniu”
   * (na EVM nie wygasa i blokuje kolejne transakcje portfela): wysyłamy zamiennik z tym samym nonce i sprawdzamy,
   * która z nich weszła do bloku. Oryginał → zwykłe potwierdzenie; zamiennik → NotExecutedError (na pewno bez
   * wykonania); nic w `cancelWaitMs` → UncertainExecutionError (rozstrzyga dalej kolejka zleceń).
   * Publiczne dla testów.
   */
  async sendTx(
    chain: string,
    account: PrivateKeyAccount,
    req: { to: Hex; data: Hex; value: bigint; gas?: bigint },
    onHash?: (hash: string, meta: TxMeta) => void,
  ): Promise<TransactionReceipt> {
    const wallet = this.clients.wallet(chain, account);
    const pub = this.clients.public(chain);
    const prepared = await wallet.prepareTransactionRequest({
      account,
      chain: this.clients.chain(chain),
      to: req.to,
      data: req.data,
      value: req.value,
      gas: req.gas,
    });
    const serialized = await wallet.signTransaction(prepared as Parameters<typeof wallet.signTransaction>[0]);
    const hash = keccak256(serialized);
    const nonce = Number(prepared.nonce);
    onHash?.(hash, { nonce }); // hash i nonce zapisane PRZED wysyłką — po awarii da się uzgodnić stan
    try {
      await wallet.sendRawTransaction({ serializedTransaction: serialized });
    } catch (err) {
      if (!isNetworkError(err)) throw err; // błąd sieci: transakcja mogła dotrzeć — rozstrzyga potwierdzenie
    }
    let receipt: TransactionReceipt | null = null;
    try {
      receipt = await pub.waitForTransactionReceipt({ hash, timeout: this.timing.receiptMs, pollingInterval: 1_000 });
    } catch {
      receipt = await this.resolveStuck(chain, account, hash, nonce);
    }
    if (receipt.status !== 'success') throw new Error(`Transakcja ${hash} odrzucona przez sieć (revert)`);
    return receipt;
  }

  /** Brak potwierdzenia: zamiennik z tym samym nonce i czekanie, aż któraś z transakcji zajmie nonce. */
  private async resolveStuck(chain: string, account: PrivateKeyAccount, hash: Hex, nonce: number): Promise<TransactionReceipt> {
    const pub = this.clients.public(chain);
    try {
      await this.cancelNonce(chain, account, nonce, hash);
    } catch (err) {
      logger.warn({ chain, hash, nonce, err: errorMessage(err) }, 'EVM: nie udało się wysłać transakcji zastępczej');
    }
    const deadline = Date.now() + this.timing.cancelWaitMs;
    while (Date.now() < deadline) {
      const receipt = await pub.getTransactionReceipt({ hash }).catch(() => null);
      if (receipt) return receipt; // oryginał jednak wszedł (sukces albo revert rozstrzyga wołający)
      const used = await pub.getTransactionCount({ address: account.address, blockTag: 'latest' }).catch(() => null);
      if (used !== null && used > nonce) {
        // nonce zajęty, a oryginał bez potwierdzenia — jeszcze jedno sprawdzenie (potwierdzenie mogło dojść między odczytami)
        const late = await pub.getTransactionReceipt({ hash }).catch(() => null);
        if (late) return late;
        throw new NotExecutedError(`Transakcja ${hash} anulowana transakcją zastępczą (nonce ${nonce}) — nie wykonała się`);
      }
      await sleep(this.timing.pollMs);
    }
    throw new UncertainExecutionError(`Brak potwierdzenia transakcji ${hash} ani jej anulowania — sprawdź ją w eksploratorze`);
  }

  /**
   * Wysyła transakcję zastępczą: 0 waluty do siebie, ten sam nonce, wyższe opłaty. Gdy wejdzie do bloku, oryginał
   * już nigdy się nie wykona. Nic nie robi, gdy nonce jest już zajęty (wtedy los oryginału jest przesądzony).
   * Zwraca hash zamiennika albo null.
   */
  private async cancelNonce(chain: string, account: PrivateKeyAccount, nonce: number, origHash: Hex): Promise<Hex | null> {
    const pub = this.clients.public(chain);
    const used = await pub.getTransactionCount({ address: account.address, blockTag: 'latest' });
    if (used > nonce) return null;
    const key = `${chain}:${account.address.toLowerCase()}:${nonce}`;
    const attempt = this.cancelAttempts.get(key) ?? 0;
    const orig = await pub.getTransaction({ hash: origHash }).catch(() => null);
    let current: Fees;
    try {
      const f = await pub.estimateFeesPerGas();
      current = f.maxFeePerGas !== undefined && f.maxPriorityFeePerGas !== undefined ? { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas } : { gasPrice: f.gasPrice ?? (await pub.getGasPrice()) };
    } catch {
      current = { gasPrice: await pub.getGasPrice() };
    }
    const fees = replacementFees(orig, current, attempt);
    const wallet = this.clients.wallet(chain, account);
    const prepared = await wallet.prepareTransactionRequest({ account, chain: this.clients.chain(chain), to: account.address, value: 0n, nonce, ...fees });
    const serialized = await wallet.signTransaction(prepared as Parameters<typeof wallet.signTransaction>[0]);
    this.cancelAttempts.set(key, attempt + 1);
    if (this.cancelAttempts.size > 200) this.cancelAttempts.clear();
    const cancelHash = keccak256(serialized);
    try {
      await wallet.sendRawTransaction({ serializedTransaction: serialized });
    } catch (err) {
      if (/nonce too low|already known/i.test(errorMessage(err))) return null; // nonce zajęty albo zamiennik już w drodze
      if (!isNetworkError(err)) throw err;
    }
    logger.warn({ chain, origHash, cancelHash, nonce, attempt: attempt + 1 }, 'EVM: wysłano transakcję zastępczą (anulowanie niepotwierdzonej)');
    return cancelHash;
  }

  private async fillFromReceipt(
    chain: string,
    owner: Hex,
    token: Hex,
    receipt: TransactionReceipt,
    side: 'buy' | 'sell',
    extraGasWei: bigint,
    pre?: Balances,
  ): Promise<Fill> {
    const gasCostWei = receiptGasCost(receipt);
    const decimals = await this.decimals(chain, token);
    let before: Balances;
    let after: Balances;
    try {
      [before, after] = await Promise.all([
        this.balances(chain, owner, token, receipt.blockNumber - 1n),
        this.balances(chain, owner, token, receipt.blockNumber),
      ]);
    } catch (err) {
      // RPC bez stanu historycznego: porównanie z migawką sprzed wysyłki
      if (!pre) throw err;
      before = pre;
      after = await this.balances(chain, owner, token);
    }
    return computeEvmFill({
      side,
      nativeBefore: before.native,
      nativeAfter: after.native,
      tokenBefore: before.token,
      tokenAfter: after.token,
      gasCostWei,
      extraGasWei,
      decimals,
      txHash: receipt.transactionHash,
    });
  }

  private quoteParams(chain: string) {
    const cfg = this.registry.evm(chain);
    return { cfg, base: this.settings.get().evm.lifiBaseUrl, slippage: this.settings.get().trading.slippageBps / 10_000 };
  }

  async buy(ctx: ExecContext, valueSol: number, hooks: ExecHooks): Promise<Fill> {
    return this.limited(ctx.token.chain, 'buy', () => this.buyOnce(ctx, valueSol, hooks));
  }

  private async buyOnce(ctx: ExecContext, valueSol: number, hooks: ExecHooks): Promise<Fill> {
    const chain = ctx.token.chain;
    const account = this.getAccount(ctx.walletId);
    const token = ctx.token.address as Hex;
    const wei = BigInt(Math.floor(valueSol * 1e18));
    if (wei <= 0n) throw new Error('Kwota zakupu jest zbyt mała');
    const plan = await this.checked(chain, account, await this.planSwap(chain, account.address, EVM_NATIVE as Hex, token, wei, { legacy: true, lifiPausedBlocks: true }));
    const pre = await this.balances(chain, account.address, token);
    const receipt = await this.sendTx(chain, account, { to: plan.to, data: plan.data, value: plan.value, gas: plan.gas }, hooks.onSubmitted);
    return this.fillFromReceipt(chain, account.address, token, receipt, 'buy', 0n, pre);
  }

  async sell(ctx: ExecContext, position: Position, isLastPosition: boolean, hooks: ExecHooks): Promise<Fill> {
    return this.limited(ctx.token.chain, 'sell', () => this.sellOnce(ctx, position, isLastPosition, hooks));
  }

  private async sellOnce(ctx: ExecContext, position: Position, isLastPosition: boolean, hooks: ExecHooks): Promise<Fill> {
    const chain = ctx.token.chain;
    const account = this.getAccount(ctx.walletId);
    const token = ctx.token.address as Hex;
    const decimals = await this.decimals(chain, token);
    const start = await this.balances(chain, account.address, token);
    if (start.token === 0n) throw new NoTokensError('Brak tokenów w portfelu do sprzedaży');
    let raw = BigInt(Math.floor(position.amount * 10 ** decimals));
    // ostatnia pozycja: całość tylko, gdy reszta ponad pozycję to pył (≤ 5%). Większa reszta to tokeny spoza sesji —
    // pozycje pod callouty (FOMO/GMGN) — 10.12, sesja 90: BOBBY8888 kupił 155 XANAI, a sprzedaż zabrała 18 008, co
    // zawyżało wynik sesji i chowało callouty kont, które przestały trzymać token
    if (raw > start.token || (isLastPosition && start.token - raw <= raw / 20n)) raw = start.token;
    const { receipt, extraGasWei, pre } = await this.swapToNative(chain, account, token, raw, hooks.onSubmitted);
    return this.fillFromReceipt(chain, account.address, token, receipt, 'sell', extraGasWei, pre);
  }

  /** Saldo natywne adresu (wei). */
  async nativeBalanceWei(chain: string, owner: string): Promise<bigint> {
    return this.clients.public(chain).getBalance({ address: owner as Hex });
  }

  /**
   * Zamiana `wei` waluty natywnej na token (np. BNB → USDC) z portfela poza sesją — ta sama droga co kupno bota
   * (LI.FI, kontrola wyceny). Zwraca hash i przyrost salda tokena (jednostki surowe).
   */
  async swapNativeToToken(walletId: number, chain: string, token: string, wei: bigint): Promise<{ hash: string; received: bigint }> {
    if (wei <= 0n) throw new Error('Kwota zamiany jest zbyt mała');
    const account = this.getAccount(walletId);
    const plan = await this.checked(chain, account, await this.planSwap(chain, account.address, EVM_NATIVE as Hex, token as Hex, wei, { legacy: false, lifiPausedBlocks: false }));
    const pre = await this.balances(chain, account.address, token as Hex);
    const receipt = await this.sendTx(chain, account, { to: plan.to, data: plan.data, value: plan.value, gas: plan.gas });
    const post = await this.balances(chain, account.address, token as Hex);
    return { hash: receipt.transactionHash, received: post.token - pre.token };
  }

  /**
   * Przelew `wei` waluty natywnej (np. BNB) na token na Solanie (np. USDC) na adres `toAddress` — przez LI.FI, z tą
   * samą kontrolą wyceny (sieć, nadawca, kwota, kontrakt z allowlisty). Zwraca hash transakcji w sieci źródłowej;
   * środki docierają na Solanę później (zwykle od kilkudziesięciu sekund do kilku minut).
   */
  async bridgeNativeToSolana(walletId: number, chain: string, toToken: string, wei: bigint, toAddress: string): Promise<{ hash: string; toAmountMin: bigint }> {
    if (wei <= 0n) throw new Error('Kwota przelewu jest zbyt mała');
    const { cfg, base } = this.quoteParams(chain);
    const account = this.getAccount(walletId);
    const quote = await lifiBridgeQuote(base, this.lifiApiKey(), { chainId: cfg.chainId, fromToken: EVM_NATIVE, toToken, amount: wei, from: account.address, toAddress, slippage: 0.01 });
    checkQuote(quote, { chainId: cfg.chainId, from: account.address, expectValue: wei, allowlist: cfg.routerAllowlist, needsApproval: false });
    const tx = quote.transactionRequest;
    const receipt = await this.sendTx(chain, account, { to: tx.to as Hex, data: tx.data as Hex, value: wei, gas: tx.gasLimit ? BigInt(tx.gasLimit) : undefined });
    return { hash: receipt.transactionHash, toAmountMin: BigInt(quote.estimate.toAmountMin) };
  }

  /** Przelew waluty natywnej (np. BNB na gaz) z portfela handlowego na adres. Zwraca hash transakcji. */
  async sendNative(walletId: number, chain: string, to: string, wei: bigint): Promise<string> {
    if (wei <= 0n) throw new Error('Kwota przelewu jest zbyt mała');
    const receipt = await this.sendTx(chain, this.getAccount(walletId), { to: to as Hex, data: '0x', value: wei });
    return receipt.transactionHash;
  }

  /** Saldo tokena na adresie (jednostki surowe) — do sprzedaży tokenów kupionych poza sesją (callout na stronie platformy). */
  async tokenBalanceRaw(chain: string, owner: string, token: string): Promise<bigint> {
    return (await this.balances(chain, owner as Hex, token as Hex)).token;
  }

  /** Sprzedaż `amountRaw` tokena z portfela poza sesją (bez księgi) — ta sama droga co `sell`. Zwraca hash transakcji. */
  async sellRaw(walletId: number, chain: string, token: string, amountRaw: bigint): Promise<string> {
    if (amountRaw <= 0n) throw new Error('Brak tokenów do sprzedaży');
    const { receipt } = await this.swapToNative(chain, this.getAccount(walletId), token as Hex, amountRaw);
    return receipt.transactionHash;
  }

  /**
   * Token → waluta natywna: trasa (PancakeSwap wprost albo LI.FI), zgoda (approve) dla jej kontraktu, gdy brak,
   * potem swap; zwraca potwierdzenie i koszt zgody.
   */
  private async swapToNative(chain: string, account: PrivateKeyAccount, token: Hex, raw: bigint, onSubmitted?: (hash: string, meta: TxMeta) => void) {
    let plan = await this.planSwap(chain, account.address, token, EVM_NATIVE as Hex, raw, { legacy: true, lifiPausedBlocks: false });
    let extraGasWei = await this.ensureAllowance(chain, account, token, plan.spender, raw);
    const ok = await this.checked(chain, account, plan);
    if (ok !== plan) {
      // symulacja wymiany wprost odrzuciła ją (np. podatek tokena) — trasa zapasowa może mieć inny kontrakt do zgody
      plan = ok;
      extraGasWei += await this.ensureAllowance(chain, account, token, plan.spender, raw);
    }
    const pre = await this.balances(chain, account.address, token);
    const receipt = await this.sendTx(chain, account, { to: plan.to, data: plan.data, value: 0n, gas: plan.gas }, onSubmitted);
    return { receipt, extraGasWei, pre };
  }

  /** Zgoda (approve) dokładnie na `raw` tokena dla `spender`, gdy obecna jest mniejsza; zwraca koszt gazu zgody (wei). */
  private async ensureAllowance(chain: string, account: PrivateKeyAccount, token: Hex, spender: Hex | null, raw: bigint): Promise<bigint> {
    if (!spender) return 0n;
    const pub = this.clients.public(chain);
    const allowance = (await pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [account.address, spender] })) as bigint;
    if (allowance >= raw) return 0n;
    const approveData = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, raw] });
    return receiptGasCost(await this.sendTx(chain, account, { to: token, data: approveData, value: 0n }));
  }

  /**
   * Wybór trasy wymiany `amount` z `fromToken` na `toToken` (EVM_NATIVE = waluta natywna). Na BNB Chain najpierw
   * wycena w pulach PancakeSwap V2/V3 (para z WBNB, zapytania tylko do odczytu): przy małym wpływie na cenę — od razu
   * wprost, bez LI.FI; przy większym — porównanie z LI.FI i lepsza z nich. Bez puli PancakeSwap — LI.FI jak dotąd.
   * `legacy` — gdy LI.FI nie zna trasy: ostatnia deska ratunku jak wcześniej, PancakeSwap V2 bez minimum na wyjściu.
   * `lifiPausedBlocks` — po HTTP 429 z LI.FI zakup, który potrzebowałby LI.FI, czeka (limit zostaje na sprzedaż).
   */
  private async planSwap(chain: string, from: Hex, fromToken: Hex, toToken: Hex, amount: bigint, o: { legacy: boolean; lifiPausedBlocks: boolean }): Promise<SwapPlan> {
    const { cfg, base, slippage } = this.quoteParams(chain);
    const nativeIn = fromToken.toLowerCase() === EVM_NATIVE;
    const nativeOut = toToken.toLowerCase() === EVM_NATIVE;
    const side = nativeIn ? 'kupno' : nativeOut ? 'sprzedaż' : 'zamiana';
    const useDirect = cfg.chainId === BSC_CHAIN_ID && this.settings.get().evm.directDex !== false && (nativeIn || nativeOut);
    const reader = this.clients.public(chain) as unknown as PancakeReader;
    const direct = useDirect
      ? await bestPancakeQuote(reader, nativeIn ? WBNB : fromToken, nativeOut ? WBNB : toToken, amount).catch((err) => {
          logger.warn({ chain, side, err: errorMessage(err) }, 'EVM: wycena PancakeSwap nieudana — trasa przez LI.FI');
          return null;
        })
      : null;

    const lifiPlan = async (): Promise<{ plan: SwapPlan; out: bigint }> => {
      const pauseMs = lifiRateLimitedMs();
      if (o.lifiPausedBlocks && pauseMs > 0) throw new NotExecutedError(`LI.FI ograniczył zapytania — nowe zakupy wstrzymane jeszcze ~${Math.ceil(pauseMs / 1000)} s, limit zostaje na sprzedaż`);
      const quote: LifiQuote = await this.lifi(base, this.lifiApiKey(), { chainId: cfg.chainId, fromToken, toToken, amount, from, slippage });
      checkQuote(quote, { chainId: cfg.chainId, from, expectValue: nativeIn ? amount : 0n, allowlist: cfg.routerAllowlist, needsApproval: !nativeIn });
      const tx = quote.transactionRequest;
      return {
        out: BigInt(quote.estimate.toAmount || quote.estimate.toAmountMin),
        plan: { to: tx.to as Hex, data: tx.data as Hex, value: nativeIn ? amount : 0n, gas: tx.gasLimit ? BigInt(tx.gasLimit) : undefined, spender: nativeIn ? null : (quote.estimate.approvalAddress as Hex), via: `LI.FI${quote.tool ? ` (${quote.tool})` : ''}`, direct: false },
      };
    };
    const legacyPlan = (): SwapPlan => {
      const { to, data } = nativeIn ? buildDirectBuyTx(toToken, from) : buildDirectSellTx(fromToken, amount, from);
      return { to, data, value: nativeIn ? amount : 0n, spender: nativeIn ? null : PANCAKE_V2_ROUTER, via: 'PancakeSwap V2 bez minimum', direct: false };
    };
    /** LI.FI, a gdy nie zna trasy — rezerwa jak dotąd (tylko BNB Chain, tylko gdy wołający na nią pozwala) */
    const viaLifi = async (): Promise<SwapPlan> => {
      try {
        return (await lifiPlan()).plan;
      } catch (err) {
        if (cfg.chainId !== BSC_CHAIN_ID || !o.legacy || !isNoRouteError(err)) throw err;
        return legacyPlan();
      }
    };

    if (!direct) return viaLifi();
    const directPlan = (): SwapPlan => {
      const tx = buildPancakeSwap(direct, { to: from, minOut: minOut(direct.amountOut, slippage * 10_000), nativeIn, nativeOut });
      return { ...tx, via: routeLabel(direct.route), direct: true, fallback: viaLifi };
    };
    if (direct.impactPct <= DIRECT_ONLY_MAX_IMPACT_PCT) return directPlan();
    // płytka pula: LI.FI może znać lepszą trasę — porównanie wycen (LI.FI już po swojej prowizji)
    let lifi: { plan: SwapPlan; out: bigint } | null = null;
    try {
      lifi = await lifiPlan();
    } catch (err) {
      logger.info({ chain, side, impactPct: Math.round(direct.impactPct * 10) / 10, err: errorMessage(err) }, 'EVM: LI.FI bez wyceny — wymiana wprost przez PancakeSwap');
    }
    if (!lifi || direct.amountOut * 1000n >= lifi.out * DIRECT_TOLERANCE_PERMILLE) return directPlan();
    return lifi.plan;
  }

  /**
   * Wymiana wprost przez PancakeSwap: najpierw symulacja (eth_call, nic nie jest wysyłane). Odrzucona (podatek tokena
   * większy niż poślizg, zmiana ceny, pula bez płynności) → trasa zapasowa (LI.FI). Inne trasy — bez zmian.
   */
  private async checked(chain: string, account: PrivateKeyAccount, plan: SwapPlan): Promise<SwapPlan> {
    if (!plan.direct) return plan;
    try {
      await this.clients.public(chain).call({ account: account.address, to: plan.to, data: plan.data, value: plan.value });
      logger.info({ chain, via: plan.via }, 'EVM: wymiana wprost');
      return plan;
    } catch (err) {
      if (isRpcRateLimit(err)) throw err; // limit węzła — ponowi całość `limited()`
      logger.warn({ chain, via: plan.via, err: errorMessage(err).slice(0, 200) }, 'EVM: symulacja wymiany wprost odrzucona — trasa zapasowa');
      if (!plan.fallback) throw err;
      return plan.fallback();
    }
  }

  async reconcile(ctx: ExecContext, order: Order): Promise<Fill | null> {
    if (!order.txSignature) return null;
    const chain = ctx.token.chain;
    const receipt = await this.clients
      .public(chain)
      .getTransactionReceipt({ hash: order.txSignature as Hex })
      .catch(() => null);
    if (!receipt || receipt.status !== 'success') return null;
    return this.fillFromReceipt(chain, this.getAccount(ctx.walletId).address, ctx.token.address as Hex, receipt, order.side, 0n);
  }

  /**
   * Nonce transakcji zajęty, a ona sama bez udanego potwierdzenia → na pewno się nie wykona ('dropped').
   * Nonce wolny → wysyłamy zamiennik (anulowanie) i zwracamy 'pending' — kolejne sprawdzenie rozstrzygnie.
   * Błędy RPC są rzucane dalej (wołający traktuje je jako „jeszcze nie wiadomo”).
   */
  async settleUncertain(ctx: ExecContext, order: Order): Promise<'pending' | 'dropped'> {
    const nonce = order.txMeta?.nonce;
    if (!order.txSignature || nonce === undefined) return 'pending'; // zlecenie sprzed zapisu nonce — tylko ponowne sprawdzanie
    const chain = ctx.token.chain;
    const account = this.getAccount(ctx.walletId);
    const pub = this.clients.public(chain);
    const hash = order.txSignature as Hex;
    const used = await pub.getTransactionCount({ address: account.address, blockTag: 'latest' });
    if (used > nonce) {
      const receipt = await pub.getTransactionReceipt({ hash }).catch(() => null);
      return receipt?.status === 'success' ? 'pending' : 'dropped'; // udana → zaksięguje ją najbliższe reconcile
    }
    await this.cancelNonce(chain, account, nonce, hash);
    return 'pending';
  }
}
