# SolDesk — kod pętli decyzyjnej, część 2/5

## 3. Kupno i sprzedaż (ciąg dalszy)

- **`BotEngine.fanOutBuys()` — zakupy na wolnych portfelach po sygnale wejścia** (server/src/engine/trading.ts, linie 1276–1335)

```ts
  /**
   * Wachlarz zakupów: gdy jest sygnał wejścia, otwiera pozycje na części wolnych portfeli — nie tylko na jednym,
   * ale też nie zawsze na wszystkich naraz (losowy udział za każdym sygnałem, patrz niżej), żeby fale nie miały
   * zawsze tego samego, maksymalnego rozmiaru. Pominięte teraz portfele dostaną szansę przy kolejnym sygnale.
   * `decide` jest wywoływane raz na próbę (każda losuje nową kwotę); pierwsza próba ma już potwierdzony cooldown
   * i scenariusz/sygnał, więc kolejne mogą je pomijać (patrz wywołujący). Ten sam portfel nigdy nie dostaje dwóch
   * zleceń naraz — kolejka serializuje per portfel.
   */
  private fanOutBuys(ctx: {
    session: SessionRecord;
    open: Position[];
    snapshot: MarketSnapshot;
    stats: SessionStats;
    busyWalletIds: Set<number>;
    tactic: TradingConfig;
    decide: () => EntryDecision;
  }): { opened: number; lastReason: string | null; lastUsd: number; lastWalletId: number | null } {
    const { queue, risk } = this.d;
    let opened = 0;
    let lastReason: string | null = null;
    let lastUsd = 0;
    let lastWalletId: number | null = null;
    // przy wielu wolnych portfelach na sygnał reaguje tylko losowa ich część (30-90%) — inaczej każda fala
    // miałaby zawsze ten sam, maksymalny rozmiar (wszystkie naraz), co wygląda sztucznie/zrobotyzowanie.
    // Przy małej liczbie portfeli (typowy przypadek: 1-3) reagują zawsze wszystkie — nie ma czego rozbijać,
    // a losowe pominięcie jedynego portfela zablokowałoby bota mimo poprawnego sygnału.
    const free = this.d.getWallets(ctx.session).filter((w) => !ctx.busyWalletIds.has(w.id));
    const participationRate = free.length > 3 ? 0.3 + Math.random() * 0.6 : 1;
    const participantIds = new Set(free.filter(() => Math.random() < participationRate).map((w) => w.id));
    for (;;) {
      const decision = ctx.decide();
      if (decision.action === 'skip') {
        if (opened === 0) lastReason = decision.reason;
        break;
      }
      const wallets = this.d.getWallets(ctx.session).filter((w) => participantIds.has(w.id) && !ctx.busyWalletIds.has(w.id));
      if (!wallets.length) break;
      // cel wolumenu 24h (patrz volumeTarget.ts): im dalej od celu, tym większe zlecenia i krótszy odstęp między nimi
      const { sizeMul, cooldownMul } = getVolumeTargetMultiplier(ctx.tactic, ctx.session.tokenAddress);
      this.volumeTargetCooldownMul = cooldownMul;
      // nie przekraczaj globalnych limitów kwoty transakcji — inaczej duży sizeMul tylko odrzucałby zlecenie w checkBuy
      const adjustedUsd = Math.min(ctx.tactic.maxTradeUsd, Math.max(ctx.tactic.minTradeUsd, decision.usd * sizeMul));
      const check = risk.checkBuyOnWallets({ session: ctx.session, usd: adjustedUsd, solUsd: ctx.snapshot.solUsd, stats: ctx.stats, openPositions: ctx.open, wallets, manual: false });
      if (!check.ok) {
        if (opened === 0) lastReason = `ryzyko: ${check.reason}`;
        break;
      }
      ctx.busyWalletIds.add(check.walletId);
      // pierwszy zakup w fali reaguje od razu (szybka reakcja na sygnał); kolejne w tej samej fali startują
      // z losowym opóźnieniem — bez tego wszystkie portfele otwierałyby pozycje co do milisekundy, a potem
      // (mając ten sam moment otwarcia) tak samo razem dobijałyby do maks. czasu trzymania
      const notBeforeMs = opened === 0 ? 0 : Math.round(Math.random() * ENTRY_SPREAD_MS);
      queue.enqueue({ sessionId: ctx.session.id, side: 'buy', walletId: check.walletId, valueSol: check.valueSol, reason: decision.reason, notBeforeMs });
      opened++;
      lastReason = decision.reason;
      lastUsd = adjustedUsd;
      lastWalletId = check.walletId;
    }
    return { opened, lastReason, lastUsd, lastWalletId };
  }
```

- **`RiskManager.checkBuy()` — bramka ryzyka przed każdym zakupem** (server/src/engine/trading.ts, linie 566–607)

```ts
  checkBuy(p: BuyParams & { walletId: number; balanceSol: number | null; pendingBuyValueSol?: number; pendingOrderCount?: number; pendingBuyCount?: number }): RiskResult {
    const cfg = this.settings.get();
    const { trading: t, risk: r } = cfg;
    const allowedStatus = p.manual ? ['running', 'paused'] : ['running'];
    if (!allowedStatus.includes(p.session.status)) return { ok: false, reason: `sesja w stanie ${p.session.status}` };
    // bez znanego salda limity strat liczyłyby się od fałszywego kapitału (wynik ≥ 0) — nie otwieramy nowych pozycji
    if (p.stats.balanceKnown === false) return { ok: false, reason: 'saldo portfeli nieznane (RPC) — nowe zakupy wstrzymane do odczytu salda' };
    if (!(p.solUsd > 0)) return { ok: false, reason: 'brak kursu waluty natywnej w USD' };
    if (p.usd < t.minTradeUsd) return { ok: false, reason: `kwota poniżej minimum ${t.minTradeUsd} USD` };
    if (p.usd > t.maxTradeUsd) return { ok: false, reason: `kwota powyżej maksimum ${t.maxTradeUsd} USD` };
    if (p.openPositions.length + (p.pendingBuyCount ?? 0) >= t.maxOpenPositions) return { ok: false, reason: 'limit otwartych pozycji' };

    const breach = this.checkLimits(p.stats);
    if (breach) return { ok: false, reason: breach };

    if (this.repo.countTrades(p.session.id) + (p.pendingOrderCount ?? 0) >= r.maxTradesPerSession) return { ok: false, reason: 'limit transakcji w sesji' };
    if (this.repo.countTrades(p.session.id, Date.now() - 3600_000) + (p.pendingOrderCount ?? 0) >= r.maxTradesPerHour) {
      return { ok: false, reason: 'limit transakcji na godzinę' };
    }

    const deployedUsd = (p.openPositions.reduce((a, x) => a + x.costSol, 0) + (p.pendingBuyValueSol ?? 0)) * p.solUsd;
    if (deployedUsd + p.usd > r.maxDeployedUsd + 1e-9) {
      return { ok: false, reason: `limit kapitału w pozycjach (${r.maxDeployedUsd} USD)` };
    }
    const equityUsd = p.stats.currentCapital.usd;
    if (equityUsd > 0 && ((deployedUsd + p.usd) / equityUsd) * 100 > r.maxDeployedPctOfEquity + 1e-9) {
      return { ok: false, reason: `limit ${r.maxDeployedPctOfEquity}% kapitału w pozycjach` };
    }

    const valueSol = p.usd / p.solUsd;
    if (p.balanceSol === null) return { ok: false, reason: 'nieznane saldo portfela' };
    const chain = p.session.chain;
    const sym = p.session.nativeSymbol;
    const required = valueSol + this.chains.networkFeeEstimate(chain) + this.chains.firstBuyRent(p.session, !this.repo.walletHasPosition(p.session.id, p.walletId)) + this.chains.gasReserve(chain);
    if (required > p.balanceSol + 1e-12) {
      return {
        ok: false,
        reason: `niewystarczające saldo portfela${p.walletId ? ` #${p.walletId}` : ''}: potrzeba ${required.toFixed(6)} ${sym} (z opłatami i rezerwą), dostępne ${p.balanceSol.toFixed(6)} ${sym}`,
      };
    }
    return { ok: true, valueSol, walletId: p.walletId };
  }
```

- **`OrderQueue.enqueue()` — dodanie zlecenia do kolejki** (server/src/engine/trading.ts, linie 660–696)

```ts
  /**
   * Kupno: `walletId` wskazuje portfel, z którego kupić (domyślnie główny).
   * Sprzedaż: portfel zawsze wynika z pozycji — tokeny są na portfelu, który ją otworzył.
   */
  enqueue(o: {
    sessionId: number;
    side: OrderSide;
    walletId?: number;
    valueSol?: number | null;
    positionId?: number | null;
    reason: string;
    priority?: number;
    /** Opóźnia start wykonania (nie samo zapisanie) — do rozkładania wachlarza zakupów na kilku portfelach w czasie. */
    notBeforeMs?: number;
  }): Order {
    let walletId = o.walletId ?? MAIN_WALLET_ID;
    if (o.side === 'sell' && o.positionId) {
      const dup = this.d.repo
        .listOrders({ sessionId: o.sessionId, statuses: ['pending', 'executing'] })
        .find((x) => x.side === 'sell' && x.positionId === o.positionId);
      if (dup) return dup;
      walletId = this.d.repo.getPosition(o.positionId)?.walletId ?? walletId;
    }
    const order = this.d.repo.createOrder({
      sessionId: o.sessionId,
      walletId,
      side: o.side,
      valueSol: o.valueSol ?? null,
      positionId: o.positionId ?? null,
      reason: o.reason,
      priority: o.priority,
      notBeforeMs: o.notBeforeMs,
    });
    this.d.bus.emit('order.updated', order);
    this.kick();
    return order;
  }
```

- **`OrderQueue.dispatch()` — wybór zleceń do wykonania (serializacja per portfel)** (server/src/engine/trading.ts, linie 717–753)

```ts
  /**
   * Odpala wykonanie dla każdego wolnego portfela z gotowym zleceniem — niezależne portfele równolegle
   * (do MAX_CONCURRENT_ORDERS naraz), ten sam portfel zawsze tylko jedno zlecenie na raz. Zastępuje dawną
   * jedną globalną kolejkę sekwencyjną: kilkadziesiąt portfeli może handlować naraz zamiast czekać w rzędzie.
   */
  private dispatch(): void {
    if (this.dispatching) return; // ktoś już odpala nową pracę w tym samym przebiegu — doda ją ten sam przebieg
    this.dispatching = true;
    try {
      if (this.wakeTimer) {
        clearTimeout(this.wakeTimer);
        this.wakeTimer = null;
      }
      if (this.busy.size < MAX_CONCURRENT_ORDERS) {
        const ready = this.d.repo.nextPendingOrdersByWallet(Date.now());
        for (const order of ready) {
          if (this.busy.size >= MAX_CONCURRENT_ORDERS) break;
          const key = this.key(order.sessionId, order.walletId);
          if (this.busy.has(key) || this.reconciling.has(key)) continue;
          this.busy.add(key);
          void this.execute(order).finally(() => {
            this.busy.delete(key);
            this.kick(); // portfel wolny — sprawdź, czy ma kolejne zlecenie (albo inny portfel czeka)
          });
        }
      }
      // zlecenia gotowe już teraz, ale czekające na zajęty portfel, ruszą przy kick() po zakończeniu tamtego zlecenia
      // (finally w execute, koniec uzgadniania) — timer tylko na przyszłe terminy, bez pętli co 50 ms w tle
      const now = Date.now();
      const at = this.d.repo.nextPendingAttemptAt(now);
      if (at !== null) this.wakeTimer = setTimeout(() => this.kick(), Math.max(50, at - now));
    } catch (err) {
      this.d.errors.record('orders.loop', err);
    } finally {
      this.dispatching = false;
    }
  }
```

- **`OrderQueue.execute()` — wykonanie zlecenia i zapis do księgi** (server/src/engine/trading.ts, linie 775–840)

```ts
  private async execute(pending: Order): Promise<void> {
    const { repo, bus, errors, settings, getExecutor } = this.d;
    const session = repo.getSession(pending.sessionId);
    const token = session ? repo.getSessionToken(session.id) : null;
    if (!session || !token || !EXECUTABLE_SESSION.has(session.status)) {
      this.cancel(pending, 'sesja nieaktywna');
      return;
    }
    const position = pending.positionId ? repo.getPosition(pending.positionId) : null;
    if (pending.side === 'sell' && (!position || position.status !== 'open')) {
      this.cancel(pending, 'pozycja już zamknięta');
      return;
    }
    let order = repo.updateOrder(pending.id, { status: 'executing', attempts: pending.attempts + 1 });
    bus.emit('order.updated', order);
    const executor = getExecutor(session);
    /** podpis wysłany w TEJ próbie (nie w poprzedniej, wygasłej) — tylko on może jeszcze trafić do sieci */
    let submitted: string | null = null;
    const hooks = {
      onSubmitted: (sig: string, meta?: TxMeta) => {
        submitted = sig;
        order = repo.updateOrder(order.id, { txSignature: sig, txMeta: meta ?? null });
        bus.emit('order.updated', order);
      },
    };
    try {
      const ctx = { session, token, walletId: order.walletId, firstBuyOnWallet: !repo.walletHasPosition(session.id, order.walletId) };
      let fill: Fill;
      if (order.side === 'buy') {
        if (!order.valueSol || order.valueSol <= 0) throw new Error('Brak kwoty zlecenia kupna');
        fill = await executor.buy(ctx, order.valueSol, hooks);
      } else {
        // ostatnia pozycja na tym portfelu: sprzedaj całe saldo tokena (bez pyłu)
        const isLast = repo.listOpenPositions(session.id).filter((p) => p.walletId === order.walletId).length === 1;
        fill = await executor.sell(ctx, position!, isLast, hooks);
      }
      this.publish(this.apply(order, fill));
    } catch (err) {
      // na pewno niewykonana (anulowana zamiennikiem): sprzedaż ponawiamy, kupna nie — jego sygnał jest już nieaktualny
      const retryable = err instanceof RetryableError || (err instanceof NotExecutedError && order.side === 'sell');
      const max = settings.get().risk.maxOrderRetries;
      const message = errorMessage(err);
      if (err instanceof UncertainExecutionError && submitted) {
        // transakcja wysłana, ale wynik nieznany (brak potwierdzenia, nieczytelna transakcja) — mogła się wykonać.
        // Oznaczenie jako nieudane gubiłoby pozycję (kupno) albo zostawiało „otwartą” pozycję bez tokenów (sprzedaż),
        // a ponowienie groziłoby podwójnym zleceniem. Zlecenie zostaje w toku i blokuje portfel do uzgodnienia z siecią.
        order = repo.updateOrder(order.id, { error: `wynik niepewny — uzgadniam z siecią: ${message}` });
        bus.emit('order.updated', order);
        errors.record('orders', err, { level: 'warn', context: { orderId: order.id, side: order.side, tx: submitted } });
        this.startReconcile(order, Date.now() + this.reconcileCfg().windowMs);
        return;
      }
      if (retryable && order.attempts < max) {
        order = repo.updateOrder(order.id, {
          status: 'pending',
          error: message,
          nextAttemptAt: Date.now() + 1000 * 2 ** order.attempts,
        });
        errors.record('orders', err, { level: 'warn', context: { orderId: order.id, side: order.side, attempt: order.attempts } });
      } else {
        order = repo.updateOrder(order.id, { status: 'failed', error: message });
        errors.record('orders', err, { context: { orderId: order.id, side: order.side, attempts: order.attempts } });
      }
      bus.emit('order.updated', order);
    }
  }
```

- **`PaperExecutor.buy()` (symulacja)** (server/src/execution/paperExecutor.ts, linie 37–55)

```ts
  async buy(ctx: ExecContext, valueSol: number): Promise<Fill> {
    await sleep(250 + Math.random() * 450); // symulowane opóźnienie sieci
    const t = this.settings.get().trading;
    const market = this.currentPrice();
    const fillPrice = market * (1 + t.paperSlippagePct / 100);
    const feeSol = valueSol * (t.paperPlatformFeePct / 100);
    const amount = (valueSol - feeSol) / fillPrice;
    return {
      amount,
      decimals: 6,
      valueSol,
      feeSol,
      networkFeeSol: this.networkFee(ctx.session.chain),
      rentSol: this.chains.firstBuyRent(ctx.session, ctx.firstBuyOnWallet),
      priceSol: valueSol / amount,
      marketPriceSol: market,
      txSignature: null,
    };
  }
```

- **`PaperExecutor.sell()` (symulacja)** (server/src/execution/paperExecutor.ts, linie 57–76)

```ts
  async sell(ctx: ExecContext, position: Position): Promise<Fill> {
    await sleep(250 + Math.random() * 450);
    const t = this.settings.get().trading;
    const market = this.currentPrice();
    const fillPrice = market * (1 - t.paperSlippagePct / 100);
    const gross = position.amount * fillPrice;
    const feeSol = gross * (t.paperPlatformFeePct / 100);
    const valueSol = gross - feeSol;
    return {
      amount: position.amount,
      decimals: position.decimals,
      valueSol,
      feeSol,
      networkFeeSol: this.networkFee(ctx.session.chain),
      rentSol: 0,
      priceSol: valueSol / position.amount,
      marketPriceSol: market,
      txSignature: null,
    };
  }
```

- **`JupiterExecutor.buy()` (Solana live)** (server/src/execution/jupiterExecutor.ts, linie 143–150)

```ts
  async buy(ctx: ExecContext, valueSol: number, hooks: ExecHooks): Promise<Fill> {
    const kp = this.getKeypair(ctx.walletId);
    const lamports = Math.floor(valueSol * 1e9);
    if (lamports <= 0) throw new Error('Kwota zakupu jest zbyt mała');
    const quote = await this.quote(WSOL_MINT, ctx.token.address, String(lamports));
    const signature = await this.swapAndConfirm(quote, kp, hooks);
    return this.parseFill(await this.loadTx(signature), kp.address, ctx.token.address, 'buy', signature);
  }
```

- **`JupiterExecutor.sell()` (Solana live)** (server/src/execution/jupiterExecutor.ts, linie 152–161)

```ts
  async sell(ctx: ExecContext, position: Position, isLastPosition: boolean, hooks: ExecHooks): Promise<Fill> {
    const kp = this.getKeypair(ctx.walletId);
    const balance = await this.rpc.getTokenBalance(kp.address, ctx.token.address);
    if (balance.raw === 0n) throw new Error('Brak tokenów w portfelu do sprzedaży');
    let raw = BigInt(Math.floor(position.amount * 10 ** balance.decimals));
    if (isLastPosition || raw > balance.raw) raw = balance.raw; // ostatnia pozycja: sprzedaj całość (bez pyłu)
    const quote = await this.quote(ctx.token.address, WSOL_MINT, raw.toString());
    const signature = await this.swapAndConfirm(quote, kp, hooks);
    return this.parseFill(await this.loadTx(signature), kp.address, ctx.token.address, 'sell', signature);
  }
```

- **`EvmExecutor.buy()` (EVM live)** (server/src/execution/evmExecutor.ts, linie 284–302)

```ts
  async buy(ctx: ExecContext, valueSol: number, hooks: ExecHooks): Promise<Fill> {
    const chain = ctx.token.chain;
    const { cfg, base, slippage } = this.quoteParams(chain);
    const account = this.getAccount(ctx.walletId);
    const token = ctx.token.address as Hex;
    const wei = BigInt(Math.floor(valueSol * 1e18));
    if (wei <= 0n) throw new Error('Kwota zakupu jest zbyt mała');
    const quote = await lifiQuote(base, this.lifiApiKey(), { chainId: cfg.chainId, fromToken: EVM_NATIVE, toToken: token, amount: wei, from: account.address, slippage });
    checkQuote(quote, { chainId: cfg.chainId, from: account.address, expectValue: wei, allowlist: cfg.routerAllowlist, needsApproval: false });
    const pre = await this.balances(chain, account.address, token);
    const tx = quote.transactionRequest;
    const receipt = await this.sendTx(
      chain,
      account,
      { to: tx.to as Hex, data: tx.data as Hex, value: wei, gas: tx.gasLimit ? BigInt(tx.gasLimit) : undefined },
      hooks.onSubmitted,
    );
    return this.fillFromReceipt(chain, account.address, token, receipt, 'buy', 0n, pre);
  }
```
