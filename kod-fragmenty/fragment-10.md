Fragment 10/15: BotEngine.evaluateFlow() — cykl taktyki Kontra (wyjścia, sprzedaż, kupno) — część 1/2
(server/src/engine/trading.ts, linie 1470–1531)

```ts
  /**
   * Taktyka Kontra: bot patrzy na ostatnie transakcje na rynku (wszystkie, także z portfeli tego panelu). Fala sprzedaży → kupno losowej kwoty,
   * fala kupna → sprzedaż najbardziej zyskownej pozycji. TP/SL każdej pozycji liczone na bieżąco ze zmienności i kosztów.
   */
  private evaluateFlow(c: { sid: number; session: SessionRecord; cfg: AppSettings; snapshot: MarketSnapshot; analysis: MarketAnalysis | null; open: Position[]; stats: SessionStats; now: number }): void {
    const { market, queue } = this.d;
    const { sid, session, cfg, snapshot, analysis, open, now } = c;
    const t = cfg.trading;
    const trades = market.trades;
    const price = snapshot.priceSol;
    const tradesMaxAge = Math.max(cfg.risk.maxDataAgeSeconds, 75);
    const tradesFresh = market.tradesFresh(tradesMaxAge);
    // cichy rynek: mało transakcji od zwykłego progu → niższe progi, dłuższe okno, ciaśniejszy TP (bez świeżych danych tryb się nie zmienia)
    const activity = flowActivity(trades, now, t);
    if (tradesFresh) this.flowQuiet = isQuietMarket(activity, t, this.flowQuiet);
    const quiet = this.flowQuiet;
    const fc = flowConfig({ ...t, flowDominance: pickFlowDominance(t) }, quiet);
    const levels = (costSol: number) => dynamicLevels({ analysis, trades, now, cfg: t, timeframeSec: cfg.analysis.timeframeSec, costSol, quiet });
    const levelsFor = (p: Position) => levels(p.costSol);
    let flow = readFlow(trades, { now, consumedTs: this.flowConsumedTs, cfg: fc });

    // bezczynność: licznik mierzy czas od ostatniej FAKTYCZNEJ reakcji bota (zerowany tylko przy udanym zleceniu
    // niżej), nie od samego pojawienia się sygnału — inaczej sygnał sprzedaży bez pozycji do sprzedania (sygnał
    // jest, ale nic się nie dzieje) trzymałby licznik wiecznie wyzerowany i bot nigdy by nie spróbował kupić
    if (this.flowIdleSince == null) this.flowIdleSince = now;
    if (fc.flowIdleEnabled && now - this.flowIdleSince >= fc.flowIdleSeconds * 1000) {
      if (!flow.signal) {
        const forced = lastTradeSignal(trades, fc, now);
        if (forced) flow = { ...flow, signal: forced.signal, trigger: 'idle', avgTriggerUsd: forced.usd };
      }
      if (open.length === 0 && flow.signal !== 'buy') {
        // brak sygnału albo sygnał sprzedaży (także wymuszony z ostatniej transakcji rynku, gdy ktoś kupił) jest bez
        // znaczenia, gdy nie ma żadnej otwartej pozycji — po bezczynności bot próbuje otworzyć pierwszą
        flow = { ...flow, signal: 'buy', trigger: 'idle', avgTriggerUsd: (fc.minTradeUsd + fc.maxTradeUsd) / 2 };
      }
    }

    // poziomy „typowej” pozycji do pokazania w panelu: średnia otwartych albo środek przedziału kwot
    const refCost = open.length ? open.reduce((a, p) => a + p.costSol, 0) / open.length : (t.minTradeUsd + t.maxTradeUsd) / 2 / Math.max(1e-9, snapshot.solUsd);
    const ref = levels(refCost);
    this.setFlow({
      windowSec: fc.flowWindowSeconds,
      quiet,
      activity,
      minTradeUsd: fc.flowMinTradeUsd,
      triggerCount: fc.flowTriggerCount,
      sells: flow.sells,
      buys: flow.buys,
      sellUsd: flow.sellUsd,
      buyUsd: flow.buyUsd,
      signal: flow.signal,
      trigger: flow.trigger,
      streak: flow.streak,
      takeProfitPct: ref.takeProfitPct,
      stopLossPct: ref.stopLossPct,
      volatilityPct: ref.volatilityPct,
      consumedTs: this.flowConsumedTs,
      updatedAt: now,
    });

    // 1. dynamiczne TP/SL, twardy SL, maks. czas trzymania
    let exits = 0;
```
