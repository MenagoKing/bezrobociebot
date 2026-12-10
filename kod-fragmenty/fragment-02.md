Fragment 2/15: BotEngine: detach(), pause(), resume(), shutdown() — kod zaraz po attach()
(server/src/engine/trading.ts, linie 1217–1248)

```ts
  detach(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.sessionId = null;
    this.paused = false;
    this.watchingSince = null;
    this.lastSignal = null;
    this.flow = null;
    this.go('IDLE', 'koniec sesji');
  }

  pause(reason: string): void {
    this.paused = true;
    this.setSignal(`wstrzymano: ${reason}`);
    this.settle(reason);
  }

  resume(): void {
    this.paused = false;
    this.errorUntil = 0;
    this.settle('wznowienie');
  }

  shutdown(): void {
    if (this.sessionId !== null) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.sessionId = null;
      this.go('IDLE', 'zamykanie aplikacji');
    }
    this.go('OFFLINE', 'zamykanie aplikacji');
  }
```
