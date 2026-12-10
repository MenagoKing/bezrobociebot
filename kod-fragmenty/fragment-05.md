Fragment 5/15: BotEngine.fanOutBuys() — decyzja o zakupach na portfelach; tu jest wywołanie getVolumeTargetMultiplier — część 2/2
(server/src/engine/trading.ts, linie 1328–1335)

```ts
      queue.enqueue({ sessionId: ctx.session.id, side: 'buy', walletId: check.walletId, valueSol: check.valueSol, reason: decision.reason, notBeforeMs });
      opened++;
      lastReason = decision.reason;
      lastUsd = adjustedUsd;
      lastWalletId = check.walletId;
    }
    return { opened, lastReason, lastUsd, lastWalletId };
  }
```
