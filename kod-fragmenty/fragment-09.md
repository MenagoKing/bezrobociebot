Fragment 9/15: BotEngine.evaluate() — jeden cykl decyzyjny — część 2/2
(server/src/engine/trading.ts, linie 1458–1468)

```ts
    if (result.opened === 0) return this.setSignal(result.lastReason ?? 'brak wolnych portfeli');

    this.lastBuyAt = now;
    this.activeCooldownSeconds = Math.max(1, Math.round(pickCooldownSeconds(cfg.trading) * this.volumeTargetCooldownMul));
    if (result.opened === 1) {
      const where = result.lastWalletId ? ` z portfela #${result.lastWalletId}` : '';
      this.setSignal(`sygnał kupna ${result.lastUsd.toFixed(2)} USD${where} (${analysis?.scenario})`);
    } else {
      this.setSignal(`sygnał kupna → otwarto ${result.opened} poz. naraz (${analysis?.scenario})`);
    }
  }
```
