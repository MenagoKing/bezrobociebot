Fragment 6/15: BotEngine.onOrder() — reakcja na zmianę statusu zlecenia
(server/src/engine/trading.ts, linie 1337–1350)

```ts
  private onOrder(order: Order): void {
    if (order.sessionId !== this.sessionId) return;
    if (order.status === 'filled') {
      this.lastAction = `${order.side === 'buy' ? 'Kupno' : 'Sprzedaż'} #${order.id} (${order.reason})`;
      if (order.side === 'buy') this.lastBuyAt = Date.now();
      this.errorUntil = 0;
      if (this.sm.state === 'ERROR') this.lastError = null;
    }
    if (order.status === 'failed') {
      this.enterError(`Zlecenie #${order.id} nieudane: ${order.error ?? 'nieznany błąd'}`);
      return this.settle(`zlecenie #${order.id}: failed`);
    }
    this.settle(`zlecenie #${order.id}: ${order.status}`);
  }
```
