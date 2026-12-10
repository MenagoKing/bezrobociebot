Fragment 7/15: BotEngine.schedule() i tick() — główna pętla (to jest „onTick”)
(server/src/engine/trading.ts, linie 1352–1357; server/src/engine/trading.ts, linie 1359–1368)

```ts
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.sessionId === null) return;
    const ms = this.d.settings.get().trading.evaluationIntervalSeconds * 1000;
    this.timer = setTimeout(() => void this.tick(), ms);
  }

// …

  private async tick(): Promise<void> {
    try {
      this.evaluate();
    } catch (err) {
      this.d.errors.record('engine', err);
      this.enterError(errorMessage(err));
    } finally {
      this.schedule();
    }
  }
```
