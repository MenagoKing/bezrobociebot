Fragment 12/15: Ledger.applyBuy() — zapis kupna; tu jest recordTrade (licznik wolumenu)
(server/src/engine/trading.ts, linie 389–432)

```ts
  applyBuy(session: SessionRecord, order: Order, fill: Fill, solUsd: number): LedgerResult {
    return this.repo.db.tx(() => {
      const now = Date.now();
      const position = this.repo.createPosition({
        sessionId: session.id,
        walletId: order.walletId,
        openedAt: now,
        amount: fill.amount,
        decimals: fill.decimals,
        entryPriceSol: fill.priceSol,
        entryPriceUsd: fill.priceSol * solUsd,
        costSol: fill.valueSol + fill.networkFeeSol,
        peakPriceSol: fill.marketPriceSol,
        feesSol: fill.feeSol + fill.networkFeeSol,
      });
      const trade = this.repo.insertTrade({
        sessionId: session.id,
        positionId: position.id,
        side: 'buy',
        ts: now,
        priceSol: fill.priceSol,
        priceUsd: fill.priceSol * solUsd,
        amount: fill.amount,
        valueSol: fill.valueSol,
        valueUsd: fill.valueSol * solUsd,
        feeSol: fill.feeSol,
        networkFeeSol: fill.networkFeeSol,
        solUsd,
        txSignature: fill.txSignature,
        mode: session.mode,
        reason: order.reason,
      });
      recordTrade(session.tokenAddress, trade.valueUsd);
      const updated = this.repo.updateSession(session.id, {
        paperBalanceSol:
          session.mode === 'paper'
            ? session.paperBalanceSol - fill.valueSol - fill.networkFeeSol - fill.rentSol
            : session.paperBalanceSol,
        rentPaidSol: session.rentPaidSol + fill.rentSol,
      });
      const filled = this.repo.updateOrder(order.id, { status: 'filled', tradeId: trade.id, error: null });
      return { trade, position, session: updated, order: filled };
    });
  }
```
