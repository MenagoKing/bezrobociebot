# SolDesk — kod pętli decyzyjnej, część 3/5

## 3. Kupno i sprzedaż (ciąg dalszy)

- **`EvmExecutor.sell()` (EVM live)** (server/src/execution/evmExecutor.ts, linie 304–334)

```ts
  async sell(ctx: ExecContext, position: Position, isLastPosition: boolean, hooks: ExecHooks): Promise<Fill> {
    const chain = ctx.token.chain;
    const { cfg, base, slippage } = this.quoteParams(chain);
    const account = this.getAccount(ctx.walletId);
    const token = ctx.token.address as Hex;
    const decimals = await this.decimals(chain, token);
    const start = await this.balances(chain, account.address, token);
    if (start.token === 0n) throw new Error('Brak tokenów w portfelu do sprzedaży');
    let raw = BigInt(Math.floor(position.amount * 10 ** decimals));
    if (isLastPosition || raw > start.token) raw = start.token; // ostatnia pozycja: całość (bez pyłu)

    const quote = await lifiQuote(base, this.lifiApiKey(), { chainId: cfg.chainId, fromToken: token, toToken: EVM_NATIVE, amount: raw, from: account.address, slippage });
    checkQuote(quote, { chainId: cfg.chainId, from: account.address, expectValue: 0n, allowlist: cfg.routerAllowlist, needsApproval: true });
    const spender = quote.estimate.approvalAddress as Hex;
    const pub = this.clients.public(chain);
    const allowance = (await pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [account.address, spender] })) as bigint;
    let extraGasWei = 0n;
    if (allowance < raw) {
      const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, raw] });
      extraGasWei = receiptGasCost(await this.sendTx(chain, account, { to: token, data, value: 0n }));
    }
    const pre = await this.balances(chain, account.address, token);
    const tx = quote.transactionRequest;
    const receipt = await this.sendTx(
      chain,
      account,
      { to: tx.to as Hex, data: tx.data as Hex, value: 0n, gas: tx.gasLimit ? BigInt(tx.gasLimit) : undefined },
      hooks.onSubmitted,
    );
    return this.fillFromReceipt(chain, account.address, token, receipt, 'sell', extraGasWei, pre);
  }
```

## 4. Odniesienia do `useAdaptiveStrategy`, `adaptive*`, `antiPattern*`

- **Schemat ustawień (obecny kod) — `server/src/config/schema.ts`** (server/src/config/schema.ts, linie 57–87)

```ts
    useAdaptiveStrategy: z.boolean().optional(),

    adaptiveVolatilityHigh: z.number().min(0).max(1000).optional(),
    adaptiveVolatilityLow: z.number().min(0).max(1000).optional(),
    adaptiveCooldownMultiplierLowVol: z.number().min(0).max(10).optional(),
    adaptiveCooldownMultiplierHighVol: z.number().min(0).max(10).optional(),
    adaptiveFlowTriggerDecrementHighVol: z.number().min(0).max(100).optional(),
    adaptiveFlowTriggerIncrementLowVol: z.number().min(0).max(100).optional(),
    adaptiveFlowDominanceMultiplierHighVol: z.number().min(0).max(10).optional(),
    adaptiveFlowDominanceMultiplierLowVol: z.number().min(0).max(10).optional(),
    adaptiveMaxTradeUsdMultiplierHighVolRatio: z.number().min(0).max(10).optional(),
    adaptiveMinTradeUsdMultiplierHighVolRatio: z.number().min(0).max(10).optional(),
    adaptiveCooldownMultiplierStrongBullish: z.number().min(0).max(10).optional(),
    adaptiveFlowTriggerIncrementBearish: z.number().min(0).max(100).optional(),
    adaptiveLiquidityMaxPositionRatio: z.number().min(0).max(1).optional(),
    adaptiveIdleThresholdSeconds: z.number().min(0).max(86_400).optional(),
    adaptiveIdleMinTrades: z.number().min(0).max(1000).optional(),

    antiPatternWindow: z.number().min(0).max(1000).optional(),
    antiPatternAllBuysSkipProb: z.number().min(0).max(1).optional(),
    antiPatternRegularIntervalSkipProb: z.number().min(0).max(1).optional(),
    antiPatternCvThreshold: z.number().min(0).max(10).optional(),

    positionSizeVolatilityHigh: z.number().min(0).max(1000).optional(),
    positionSizeVolatilityLow: z.number().min(0).max(1000).optional(),
    positionSizeMultiplierHighVol: z.number().min(0).max(10).optional(),
    positionSizeMultiplierLowVol: z.number().min(0).max(10).optional(),

    staggerDelayMultiplier: z.number().min(0).max(10).optional(),

    backtestCapitalFraction: z.number().min(0).max(1).optional(),
```

- **Wartości domyślne (obecny kod) — `server/src/config/schema.ts`** (server/src/config/schema.ts, linie 280–310)

```ts
    useAdaptiveStrategy: false,

    adaptiveVolatilityHigh: 15,
    adaptiveVolatilityLow: 4,
    adaptiveCooldownMultiplierLowVol: 1.3,
    adaptiveCooldownMultiplierHighVol: 0.8,
    adaptiveFlowTriggerDecrementHighVol: 1,
    adaptiveFlowTriggerIncrementLowVol: 2,
    adaptiveFlowDominanceMultiplierHighVol: 0.8,
    adaptiveFlowDominanceMultiplierLowVol: 1.4,
    adaptiveMaxTradeUsdMultiplierHighVolRatio: 1.5,
    adaptiveMinTradeUsdMultiplierHighVolRatio: 0.9,
    adaptiveCooldownMultiplierStrongBullish: 0.7,
    adaptiveFlowTriggerIncrementBearish: 1,
    adaptiveLiquidityMaxPositionRatio: 0.02,
    adaptiveIdleThresholdSeconds: 300,
    adaptiveIdleMinTrades: 3,

    antiPatternWindow: 10,
    antiPatternAllBuysSkipProb: 0.3,
    antiPatternRegularIntervalSkipProb: 0.6,
    antiPatternCvThreshold: 0.15,

    positionSizeVolatilityHigh: 20,
    positionSizeVolatilityLow: 5,
    positionSizeMultiplierHighVol: 0.7,
    positionSizeMultiplierLowVol: 1.2,

    staggerDelayMultiplier: 0.5,

    backtestCapitalFraction: 0.1,
```

- **Typy (obecny kod) — `shared/types.ts`** (shared/types.ts, linie 210–247)

```ts
  // --- Adaptacyjna strategia: master switch ---
  /** włącza adaptacyjne progi, anty-detekcję wzorców i sizing pozycji zależny od zmienności */
  useAdaptiveStrategy?: boolean;                // default false

  // --- Adaptive thresholds ---
  adaptiveVolatilityHigh?: number;               // default 15
  adaptiveVolatilityLow?: number;                // default 4
  adaptiveCooldownMultiplierLowVol?: number;     // default 1.3
  adaptiveCooldownMultiplierHighVol?: number;    // default 0.8
  adaptiveFlowTriggerDecrementHighVol?: number;  // default 1
  adaptiveFlowTriggerIncrementLowVol?: number;   // default 2
  adaptiveFlowDominanceMultiplierHighVol?: number; // default 0.8
  adaptiveFlowDominanceMultiplierLowVol?: number;  // default 1.4
  adaptiveMaxTradeUsdMultiplierHighVolRatio?: number; // default 1.5
  adaptiveMinTradeUsdMultiplierHighVolRatio?: number; // default 0.9
  adaptiveCooldownMultiplierStrongBullish?: number;   // default 0.7
  adaptiveFlowTriggerIncrementBearish?: number;       // default 1
  adaptiveLiquidityMaxPositionRatio?: number;         // default 0.02
  adaptiveIdleThresholdSeconds?: number;              // default 300
  adaptiveIdleMinTrades?: number;                     // default 3

  // --- Anti-pattern detection ---
  antiPatternWindow?: number;                   // default 10
  antiPatternAllBuysSkipProb?: number;          // default 0.3
  antiPatternRegularIntervalSkipProb?: number;  // default 0.6
  antiPatternCvThreshold?: number;              // default 0.15

  // --- Position sizing ---
  positionSizeVolatilityHigh?: number;          // default 20
  positionSizeVolatilityLow?: number;           // default 5
  positionSizeMultiplierHighVol?: number;       // default 0.7
  positionSizeMultiplierLowVol?: number;        // default 1.2

  // --- Multi-portfolio stagger ---
  staggerDelayMultiplier?: number;              // default 0.5

  // --- Backtest ---
  backtestCapitalFraction?: number;             // default 0.1
```
