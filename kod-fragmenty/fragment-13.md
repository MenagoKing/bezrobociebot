Fragment 13/15: Ledger.applySell() — zapis sprzedaży; tu jest recordTrade (licznik wolumenu)
(server/src/engine/trading.ts, linie 434–474)

```ts
  applySell(session: SessionRecord, order: Order, position: Position, fill: Fill, solUsd: number): LedgerResult {
    return this.repo.db.tx(() => {
      const now = Date.now();
      const proceeds = fill.valueSol - fill.networkFeeSol;
      const pnl = proceeds - position.costSol;
      const closed = this.repo.updatePosition(position.id, {
        status: 'closed',
        closedAt: now,
        exitPriceSol: fill.priceSol,
        exitPriceUsd: fill.priceSol * solUsd,
        proceedsSol: proceeds,
        realizedPnlSol: pnl,
        realizedPnlUsd: pnl * solUsd,
        feesSol: position.feesSol + fill.feeSol + fill.networkFeeSol,
        exitReason: order.reason,
      });
      const trade = this.repo.insertTrade({
        sessionId: session.id,
        positionId: position.id,
        side: 'sell',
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
        paperBalanceSol: session.mode === 'paper' ? session.paperBalanceSol + proceeds : session.paperBalanceSol,
      });
      const filled = this.repo.updateOrder(order.id, { status: 'filled', tradeId: trade.id, error: null });
      return { trade, position: closed, session: updated, order: filled };
    });
  }
```
