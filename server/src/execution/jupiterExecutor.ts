import type { ExecQuality, Order, Position } from '../../../shared/types.ts';
import type { SettingsService } from '../config/settingsService.ts';
import { RetryableError, fetchJson, sleep } from '../core/util.ts';
import { WSOL_MINT } from '../market/provider.ts';
import type { SolanaKeypair } from '../solana/keypair.ts';
import type { ParsedTransaction, SolanaRpc } from '../solana/rpc.ts';
import { SignatureConfirmer } from '../solana/signatureConfirmer.ts';
import { signSerializedTransaction } from '../solana/transaction.ts';
import { NoTokensError, UncertainExecutionError, type ExecContext, type ExecHooks, type Executor, type Fill } from './executor.ts';

/** Część odpowiedzi /quote, z której liczymy jakość wykonania. */
interface QuoteInfo {
  inAmount?: string;
  outAmount?: string;
  priceImpactPct?: string | number;
  slippageBps?: number;
  routePlan?: { swapInfo?: { label?: string; inputMint?: string; outputMint?: string; inAmount?: string; outAmount?: string; feeAmount?: string; feeMint?: string } }[];
}

/**
 * Wycena vs wykonanie: o ile mniej dostaliśmy niż w wycenie, opłaty puli z trasy (w SOL — opłata w tokenie
 * przeliczona kursem tego kroku trasy) i wpływ na cenę. Brak danych w wycenie → null zamiast zgadywania.
 */
export function execQuality(quote: unknown, actualOut: bigint, slippageBps: number, quoteToFillMs: number): ExecQuality | undefined {
  const q = (quote ?? {}) as QuoteInfo;
  if (!q.inAmount || !q.outAmount) return undefined;
  const quoteOut = BigInt(q.outAmount);
  const slipPct = quoteOut > 0n ? (1 - Number(actualOut) / Number(quoteOut)) * 100 : 0;
  const legs = (q.routePlan ?? []).map((r) => r.swapInfo ?? {});
  let feeSol: number | null = null;
  for (const l of legs) {
    if (!l.feeAmount || !l.feeMint) continue;
    const fee = Number(l.feeAmount);
    if (!(fee > 0)) {
      feeSol ??= 0;
      continue;
    }
    if (l.feeMint === WSOL_MINT) feeSol = (feeSol ?? 0) + fee / 1e9;
    else if (l.inputMint === WSOL_MINT && l.feeMint === l.outputMint && Number(l.outAmount) > 0) feeSol = (feeSol ?? 0) + (fee * Number(l.inAmount)) / Number(l.outAmount) / 1e9;
    else if (l.outputMint === WSOL_MINT && l.feeMint === l.inputMint && Number(l.inAmount) > 0) feeSol = (feeSol ?? 0) + (fee * Number(l.outAmount)) / Number(l.inAmount) / 1e9;
  }
  const impact = Number(q.priceImpactPct);
  const labels = [...new Set(legs.map((l) => l.label).filter((x): x is string => !!x))];
  return {
    dex: labels.length ? labels.join(' → ') : null,
    quoteIn: q.inAmount,
    quoteOut: q.outAmount,
    actualOut: actualOut.toString(),
    slipPct,
    feeSol,
    // Jupiter podaje wpływ jako ułamek (0.01 = 1%)
    impactPct: Number.isFinite(impact) ? impact * 100 : null,
    slippageBps: q.slippageBps ?? slippageBps,
    quoteToFillMs,
  };
}

interface SwapResponse {
  swapTransaction: string;
  lastValidBlockHeight: number;
}

/**
 * Klucz API działa tylko pod api.jup.ag (z nim limit jest z planu, bez niego 0,5 zapytania/s), więc przy ustawionym
 * kluczu darmowy adres lite-api zamieniamy na api.jup.ag. Klucz wysyłamy wyłącznie do domeny jup.ag po https —
 * własny adres wpisany w ustawieniach (np. pośrednik) go nie dostaje.
 */
export function jupiterEndpoint(configured: string, apiKey: string | null): { base: string; headers: Record<string, string> } {
  const base = configured.replace(/\/$/, '');
  if (!apiKey) return { base, headers: {} };
  const url = new URL(base);
  if (url.protocol !== 'https:' || !/(^|\.)jup\.ag$/.test(url.hostname)) return { base, headers: {} };
  return { base: base.replace('//lite-api.jup.ag', '//api.jup.ag'), headers: { 'x-api-key': apiKey } };
}

/**
 * Wykonanie rzeczywiste przez Jupiter Swap API: quote → swap (transakcja do podpisu) →
 * lokalny podpis → wysyłka przez RPC → potwierdzenie → odczyt faktycznych kwot z transakcji.
 * Klucz prywatny nie opuszcza procesu; podpisywane są wyłącznie transakcje, w których
 * płatnikiem i jedynym sygnatariuszem jest skonfigurowany portfel.
 */
export class JupiterExecutor implements Executor {
  readonly mode = 'live' as const;
  private rpc: SolanaRpc;
  private settings: SettingsService;
  private getKeypair: (walletId: number) => SolanaKeypair;
  /** Współdzielone między wszystkimi portfelami: potwierdzenia wielu transakcji naraz jednym zapytaniem na tick. */
  private confirmer: SignatureConfirmer;

  private apiKey: () => string | null;

  constructor(rpc: SolanaRpc, settings: SettingsService, getKeypair: (walletId: number) => SolanaKeypair, apiKey: () => string | null = () => null) {
    this.apiKey = apiKey;
    this.rpc = rpc;
    this.settings = settings;
    this.getKeypair = getKeypair;
    this.confirmer = new SignatureConfirmer(rpc);
  }

  /** Adres i nagłówki Swap API (publiczne, żeby dało się je sprawdzić testem). */
  endpoint(): { base: string; headers: Record<string, string> } {
    return jupiterEndpoint(this.settings.get().system.jupiterBaseUrl, this.apiKey());
  }

  private async quote(inputMint: string, outputMint: string, amount: string, slippageOverrideBps?: number): Promise<unknown> {
    const slippageBps = slippageOverrideBps ?? this.settings.get().trading.slippageBps;
    const q = new URLSearchParams({ inputMint, outputMint, amount, slippageBps: String(slippageBps), restrictIntermediateTokens: 'true' });
    const { base, headers } = this.endpoint();
    return fetchJson(`${base}/quote?${q}`, { headers, timeoutMs: 10_000 });
  }

  private async swapAndConfirm(quote: unknown, kp: SolanaKeypair, hooks: ExecHooks): Promise<string> {
    const { priorityFeeLamports } = this.settings.get().trading;
    const { base, headers } = this.endpoint();
    const swap = await fetchJson<SwapResponse>(`${base}/swap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: kp.address,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: priorityFeeLamports,
      }),
      timeoutMs: 15_000,
    });
    const { signed, signature } = signSerializedTransaction(swap.swapTransaction, kp);
    // podpis zapisujemy PRZED wysyłką — po awarii da się sprawdzić, czy transakcja trafiła do sieci; ważność blockhasha
    // pozwala później rozstrzygnąć na pewno, że już nie trafi (patrz settleUncertain)
    hooks.onSubmitted(signature, { lastValidBlockHeight: swap.lastValidBlockHeight });
    try {
      await this.rpc.sendTransaction(signed);
    } catch (err) {
      // błąd sieci: transakcja mogła dotrzeć — rozstrzyga potwierdzanie poniżej
      if (!(err instanceof RetryableError)) throw err;
    }

    // potwierdzanie idzie przez wspólny SignatureConfirmer: wiele transakcji (różne portfele) odpytywane
    // jednym zapytaniem na tick, zamiast każda osobną pętlą co 1.5 s — patrz solana/signatureConfirmer.ts
    return this.confirmer.confirm(signature, swap.lastValidBlockHeight, 90_000);
  }

  private async loadTx(signature: string): Promise<ParsedTransaction> {
    for (let i = 0; i < 8; i++) {
      const tx = await this.rpc.getTransaction(signature).catch(() => null);
      if (tx?.meta) return tx;
      await sleep(1000);
    }
    throw new UncertainExecutionError(`Nie udało się odczytać transakcji ${signature}`);
  }

  /** Faktyczne kwoty z metadanych transakcji (zmiany sald portfela). */
  private parseFill(tx: ParsedTransaction, owner: string, mint: string, side: 'buy' | 'sell', signature: string): Fill {
    const meta = tx.meta!;
    if (meta.err) throw new Error(`Transakcja zakończona błędem: ${JSON.stringify(meta.err)}`);
    const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
    const ownerIdx = keys.indexOf(owner);
    if (ownerIdx < 0) throw new Error('Portfel nie występuje w transakcji');
    const solDelta = (meta.postBalances[ownerIdx]! - meta.preBalances[ownerIdx]!) / 1e9;
    const fee = meta.fee / 1e9;
    const mine = (list?: { mint: string; owner?: string; accountIndex: number; uiTokenAmount: { amount: string; decimals: number } }[]) =>
      (list ?? []).filter((b) => b.mint === mint && b.owner === owner);
    const pre = mine(meta.preTokenBalances);
    const post = mine(meta.postTokenBalances);
    const decimals = post[0]?.uiTokenAmount.decimals ?? pre[0]?.uiTokenAmount.decimals ?? 6;
    const sum = (l: typeof pre) => l.reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
    const tokenDelta = Number(sum(post) - sum(pre)) / 10 ** decimals;
    // rent: nowe konto tokena (było 0 lamportów przed transakcją)
    let rentSol = 0;
    for (const b of post) {
      if (!pre.some((p) => p.accountIndex === b.accountIndex) && meta.preBalances[b.accountIndex] === 0) {
        rentSol += meta.postBalances[b.accountIndex]! / 1e9;
      }
    }
    if (side === 'buy') {
      const amount = tokenDelta;
      if (!(amount > 0)) throw new Error('Transakcja kupna nie zwiększyła salda tokena');
      const valueSol = -solDelta - fee - rentSol;
      return { amount, decimals, valueSol, feeSol: 0, networkFeeSol: fee, rentSol, priceSol: valueSol / amount, marketPriceSol: valueSol / amount, txSignature: signature };
    }
    const amount = -tokenDelta;
    if (!(amount > 0)) throw new Error('Transakcja sprzedaży nie zmniejszyła salda tokena');
    const valueSol = solDelta + fee;
    return { amount, decimals, valueSol, feeSol: 0, networkFeeSol: fee, rentSol: 0, priceSol: valueSol / amount, marketPriceSol: valueSol / amount, txSignature: signature };
  }

  async buy(ctx: ExecContext, valueSol: number, hooks: ExecHooks): Promise<Fill> {
    const kp = this.getKeypair(ctx.walletId);
    const lamports = Math.floor(valueSol * 1e9);
    if (lamports <= 0) throw new Error('Kwota zakupu jest zbyt mała');
    const t0 = Date.now();
    const quote = await this.quote(WSOL_MINT, ctx.token.address, String(lamports));
    const signature = await this.swapAndConfirm(quote, kp, hooks);
    const fill = this.parseFill(await this.loadTx(signature), kp.address, ctx.token.address, 'buy', signature);
    return this.withQuality(fill, quote, BigInt(Math.round(fill.amount * 10 ** fill.decimals)), t0);
  }

  async sell(ctx: ExecContext, position: Position, isLastPosition: boolean, hooks: ExecHooks): Promise<Fill> {
    const kp = this.getKeypair(ctx.walletId);
    const balance = await this.rpc.getTokenBalance(kp.address, ctx.token.address);
    if (balance.raw === 0n) throw new NoTokensError('Brak tokenów w portfelu do sprzedaży');
    let raw = BigInt(Math.floor(position.amount * 10 ** balance.decimals));
    // ostatnia pozycja: całość tylko, gdy reszta ponad pozycję to pył (≤ 5%) — większa reszta to tokeny spoza sesji
    // (pozycje pod callouty), których sesja nie kupiła (10.12, sesja 90 na BNB: zawyżony wynik, sprzedane callouty)
    if (raw > balance.raw || (isLastPosition && balance.raw - raw <= raw / 20n)) raw = balance.raw;
    const t0 = Date.now();
    const quote = await this.quote(ctx.token.address, WSOL_MINT, raw.toString());
    const signature = await this.swapAndConfirm(quote, kp, hooks);
    const fill = this.parseFill(await this.loadTx(signature), kp.address, ctx.token.address, 'sell', signature);
    return this.withQuality(fill, quote, BigInt(Math.round(fill.valueSol * 1e9)), t0);
  }

  /** Dopisuje do wypełnienia pomiar wycena vs wykonanie; błąd pomiaru nie może zepsuć zapisu transakcji. */
  private withQuality(fill: Fill, quote: unknown, actualOut: bigint, t0: number): Fill {
    try {
      const exec = execQuality(quote, actualOut, this.settings.get().trading.slippageBps, Date.now() - t0);
      return exec ? { ...fill, exec } : fill;
    } catch {
      return fill;
    }
  }

  /**
   * Zamiana dokładnej kwoty jednego tokena na drugi z portfela handlowego (np. SOL → USDC na „cash” konta FOMO) —
   * ta sama droga co transakcje bota: quote → swap → lokalny podpis → wysyłka → potwierdzenie. Zwraca transakcję
   * z metadanymi, żeby wołający odczytał faktyczne kwoty.
   */
  async swapExactIn(walletId: number, inputMint: string, outputMint: string, amountRaw: bigint, slippageBps: number): Promise<{ signature: string; owner: string; tx: ParsedTransaction }> {
    if (amountRaw <= 0n) throw new Error('Kwota zamiany jest zbyt mała');
    const kp = this.getKeypair(walletId);
    const quote = await this.quote(inputMint, outputMint, amountRaw.toString(), slippageBps);
    const signature = await this.swapAndConfirm(quote, kp, { onSubmitted: () => undefined });
    const tx = await this.loadTx(signature);
    if (tx.meta?.err) throw new Error(`Transakcja zakończona błędem: ${JSON.stringify(tx.meta.err)}`);
    return { signature, owner: kp.address, tx };
  }

  async reconcile(ctx: ExecContext, order: Order): Promise<Fill | null> {
    if (!order.txSignature) return null;
    const status = await this.rpc.getSignatureStatus(order.txSignature);
    if (!status || status.err || !status.confirmationStatus) return null;
    const kp = this.getKeypair(ctx.walletId);
    return this.parseFill(await this.loadTx(order.txSignature), kp.address, ctx.token.address, order.side, order.txSignature);
  }

  /**
   * Odrzucona przez sieć → na pewno bez wykonania. Nieznana sieci (z historią) przy blockhashu wygasłym z zapasem
   * → nie może już trafić do bloku. Błąd RPC jest rzucany dalej (wołający traktuje to jako „jeszcze nie wiadomo”).
   */
  async settleUncertain(_ctx: ExecContext, order: Order): Promise<'pending' | 'dropped'> {
    const lastValid = order.txMeta?.lastValidBlockHeight;
    if (!order.txSignature) return 'pending';
    const status = await this.rpc.getSignatureStatus(order.txSignature);
    if (status) return status.err ? 'dropped' : 'pending';
    if (lastValid === undefined) return 'pending'; // zlecenie sprzed zapisu ważności — tylko ponowne sprawdzanie
    const height = await this.rpc.getBlockHeight();
    return height > lastValid + 20 ? 'dropped' : 'pending';
  }
}
