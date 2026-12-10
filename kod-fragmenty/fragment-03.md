Fragment 3/15: BotEngine: enterError(), settle(), cooldownCfg()
(server/src/engine/trading.ts, linie 1250–1255; server/src/engine/trading.ts, linie 1257–1269; server/src/engine/trading.ts, linie 1271–1274)

```ts
  private enterError(message: string): void {
    this.lastError = message;
    this.errorUntil = Date.now() + this.d.settings.get().risk.errorRecoverySeconds * 1000;
    if (this.sm.state !== 'IDLE' && this.sm.state !== 'OFFLINE') this.go('ERROR', message);
    else this.publish();
  }

// …

  /** Ustala stan na podstawie faktów (kolejka, pozycje, pauza, okno błędu). */
  private settle(reason: string): void {
    const sid = this.sessionId;
    if (sid === null) return this.go('IDLE', reason);
    const active = this.d.queue.activeOrders(sid);
    const executing = active.find((o) => o.status === 'executing');
    if (executing) return this.go(executing.side === 'buy' ? 'BUYING' : 'SELLING', reason);
    if (active.length) return this.go('AWAITING_TASK', reason);
    if (this.sm.state === 'ERROR' && Date.now() < this.errorUntil) return;
    if (this.paused) return this.go('PAUSED', reason);
    const open = this.d.repo.listOpenPositions(sid).length;
    this.go(open > 0 ? 'HOLDING' : 'WATCHING', reason);
  }

// …

  /** Podmienia odstęp między zakupami w konfiguracji na aktualnie wylosowaną wartość (patrz `activeCooldownSeconds`). */
  private cooldownCfg<T extends { buyCooldownSeconds: number }>(cfg: T): T {
    return { ...cfg, buyCooldownSeconds: this.activeCooldownSeconds };
  }
```
