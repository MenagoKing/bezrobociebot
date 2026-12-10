# SolDesk — kod pętli decyzyjnej, część 1/5

Fragmenty wycięte dokładnie z plików. Obecny kod = stan roboczy; „HEAD” = ostatni commit (tam jest wycięty kod strategii adaptacyjnej).
Ważne: `evaluateFlowEntryAdaptive` nie była wywoływana nigdzie — silnik zawsze wołał `evaluateFlowEntry` (w `evaluateFlow()`), więc przełącznik `useAdaptiveStrategy` niczego nie zmieniał.

## 1. Uruchomienie pętli decyzyjnej (BotEngine)

- **`attach()` — start pętli przy rozpoczęciu/wznowieniu sesji** (server/src/engine/trading.ts, linie 1201–1215)

```ts
  attach(sessionId: number, opts: { paused: boolean }): void {
    this.sessionId = sessionId;
    this.paused = opts.paused;
    this.errorUntil = 0;
    this.lastError = null;
    this.watchingSince = Date.now();
    this.lastBuyAt = this.d.repo.listTrades({ sessionId, limit: 50 }).find((t) => t.side === 'buy')?.ts ?? null;
    this.activeCooldownSeconds = pickCooldownSeconds(this.d.settings.get().trading);
    this.flowConsumedTs = 0;
    this.flowQuiet = false;
    this.flowIdleSince = null;
    this.flow = null;
    this.settle('start sesji');
    this.schedule();
  }
```

- **`schedule()` — planuje kolejny cykl co `evaluationIntervalSeconds`** (server/src/engine/trading.ts, linie 1352–1357)

```ts
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.sessionId === null) return;
    const ms = this.d.settings.get().trading.evaluationIntervalSeconds * 1000;
    this.timer = setTimeout(() => void this.tick(), ms);
  }
```

- **`tick()` — uruchamia jeden cykl i planuje następny** (server/src/engine/trading.ts, linie 1359–1368)

```ts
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

## 2. Ocena sygnału

- **`evaluate()` — jeden cykl decyzyjny (dane, pauza, limity ryzyka, wybór trybu)** (server/src/engine/trading.ts, linie 1370–1468)

```ts
  /** Jeden cykl decyzyjny. */
  evaluate(): void {
    const sid = this.sessionId;
    if (sid === null) return;
    const { repo, market, queue, settings, risk, stats, bus } = this.d;
    const session = repo.getSession(sid);
    if (!session || !['running', 'paused'].includes(session.status)) return;
    const cfg = settings.get();
    const now = Date.now();
    this.lastEvaluationAt = now;

    const snapshot = market.snapshot;
    const analysis = market.analysis;
    const fresh = market.isFresh(cfg.risk.maxDataAgeSeconds);
    const open = repo.listOpenPositions(sid);

    // aktualizacja szczytów cen (trailing stop)
    if (fresh && snapshot) {
      for (const p of open) {
        if (snapshot.priceSol > p.peakPriceSol) {
          p.peakPriceSol = snapshot.priceSol;
          repo.updatePosition(p.id, { peakPriceSol: snapshot.priceSol });
        }
      }
    }

    if (this.sm.state === 'ERROR') {
      if (now < this.errorUntil) return;
      this.settle('automatyczne wznowienie po błędzie');
    }
    if (!fresh || !snapshot) return this.setSignal('dane rynkowe nieaktualne — decyzje wstrzymane');

    const price = snapshot.priceSol;
    if (this.paused || session.status === 'paused') {
      if (cfg.risk.pauseKeepsHardStop && cfg.trading.hardStopLossPct > 0) {
        for (const p of open) {
          if (positionPnlPct(p, price) <= -cfg.trading.hardStopLossPct) {
            queue.enqueue({ sessionId: sid, side: 'sell', positionId: p.id, reason: 'risk:hard_stop_during_pause', priority: 5 });
          }
        }
      }
      return;
    }

    const balanceSol = this.d.getBalanceSol(session);
    const st = stats.compute(session, { balanceSol, priceSol: price, solUsd: snapshot.solUsd });
    // nieznane saldo (live, błąd RPC): wynik sesji byłby fałszywy, więc limitów strat nie da się sprawdzić — zakupy
    // blokuje wtedy RiskManager.checkBuy, a wyjścia z pozycji (TP/SL, twardy SL) działają normalnie poniżej
    const breach = st.balanceKnown === false ? null : risk.checkLimits(st);
    if (breach) {
      this.setSignal(`limit ryzyka: ${breach}`);
      bus.emit('risk.breach', { reason: breach, action: cfg.risk.onLimitBreach });
      return;
    }

    if (cfg.trading.entryMode === 'counterflow') return this.evaluateFlow({ sid, session, cfg, snapshot, analysis, open, stats: st, now });
    this.setFlow(null);

    let exits = 0;
    for (const p of open) {
      const reason = evaluateExit({ position: p, priceSol: price, analysis, now, cfg: cfg.trading });
      if (reason) {
        queue.enqueue({ sessionId: sid, side: 'sell', positionId: p.id, reason, notBeforeMs: exitNotBeforeMs(reason) });
        exits++;
      }
    }
    if (exits) return this.setSignal(`wyjście z ${exits} poz.`);

    const probe = evaluateEntry({ analysis, snapshot, openPositions: open, lastBuyAt: this.lastBuyAt, now, cfg: this.cooldownCfg(cfg.trading) });
    if (probe.action === 'skip') return this.setSignal(probe.reason);

    const busyWalletIds = new Set(queue.activeOrders(sid).map((o) => o.walletId));
    let first = true;
    const result = this.fanOutBuys({
      session,
      open,
      snapshot,
      stats: st,
      busyWalletIds,
      tactic: cfg.trading,
      decide: () => {
        if (first) {
          first = false;
          return probe;
        }
        return evaluateEntry({ analysis, snapshot, openPositions: open, lastBuyAt: null, now, cfg: this.cooldownCfg(cfg.trading) });
      },
    });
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

- **`evaluateFlow()` — cykl taktyki Kontra (wyjścia, sprzedaż na sygnał, kupno)** (server/src/engine/trading.ts, linie 1470–1591)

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
    for (const p of open) {
      const reason = evaluateFlowExit({ position: p, priceSol: price, levels: levelsFor(p), now, cfg: t });
      if (reason) {
        queue.enqueue({ sessionId: sid, side: 'sell', positionId: p.id, reason, notBeforeMs: exitNotBeforeMs(reason) });
        exits++;
      }
    }
    if (exits) return this.setSignal(`wyjście z ${exits} poz. (TP +${ref.takeProfitPct}% / SL −${ref.stopLossPct}%)`);

    // GeckoTerminal trzyma transakcje w cache ~30 s, więc pobieramy je rzadziej niż cenę — stąd szerszy próg świeżości
    // (sygnał z bezczynności działa mimo braku świeżych danych — patrz wyżej)
    if (!tradesFresh && !flow.signal) return this.setSignal('czekam na świeże transakcje z rynku');

    // 2. rynek kupuje → sprzedaj jedną pozycję, która po kosztach jest na plusie
    if (flow.signal === 'sell') {
      const pick = pickFlowExit({ positions: open, priceSol: price, now, cfg: t, levelsFor });
      if (pick) {
        this.flowConsumedTs = flow.newestTs;
        this.flowIdleSince = null;
        const n = flow.trigger === 'streak' && flow.streak ? flow.streak.count : flow.buys;
        queue.enqueue({ sessionId: sid, side: 'sell', positionId: pick.id, reason: `strategy:exit:counterflow:${n}_buys` });
        return this.setSignal(`${flowTriggerText(flow)} → sprzedaję pozycję #${pick.id}`);
      }
      return this.setSignal(open.length ? `${flowTriggerText(flow)}, ale żadna pozycja nie jest na plusie po kosztach — trzymam` : `${flowTriggerText(flow)} — nie mam pozycji do sprzedania`);
    }

    // 3. rynek sprzedaje → kup losową kwotę (na tylu wolnych portfelach naraz, ile pozwalają limity ryzyka)
    const probe = evaluateFlowEntry({ flow, snapshot, openPositions: open, lastBuyAt: this.lastBuyAt, now, cfg: this.cooldownCfg(fc) });
    if (probe.action === 'skip') return this.setSignal(flow.signal === 'buy' ? `${flowTriggerText(flow)}, ale nie kupuję — ${probe.reason}` : probe.reason);

    const busyWalletIds = new Set(queue.activeOrders(sid).map((o) => o.walletId));
    let first = true;
    const result = this.fanOutBuys({
      session,
      open,
      snapshot,
      stats: c.stats,
      busyWalletIds,
      tactic: t,
      decide: () => {
        if (first) {
          first = false;
          return probe;
        }
        return evaluateFlowEntry({ flow, snapshot, openPositions: open, lastBuyAt: null, now, cfg: this.cooldownCfg(fc) });
      },
    });
    if (result.opened === 0) return this.setSignal(`${flowTriggerText(flow)}, ale nie kupuję — ${result.lastReason}`);

    this.lastBuyAt = now;
    this.activeCooldownSeconds = Math.max(1, Math.round(pickCooldownSeconds(t) * this.volumeTargetCooldownMul));
    this.flowConsumedTs = flow.newestTs;
    this.flowIdleSince = null;
    if (result.opened === 1) {
      const where = result.lastWalletId ? ` z portfela #${result.lastWalletId}` : '';
      this.setSignal(`${flowTriggerText(flow)} → kupno ${result.lastUsd.toFixed(2)} USD${where}`);
    } else {
      this.setSignal(`${flowTriggerText(flow)} → otwarto ${result.opened} poz. naraz`);
    }
  }
```

- **`readFlow()` — odczyt sygnału z transakcji na rynku** (server/src/engine/trading.ts, linie 193–227)

```ts
export function readFlow(trades: readonly FlowTrade[], ctx: { now: number; consumedTs: number; cfg: TradingConfig }): FlowRead {
  const { cfg, now } = ctx;
  const from = Math.max(now - cfg.flowWindowSeconds * 1000, ctx.consumedTs);
  const counted = trades.filter((t) => t.usd >= cfg.flowMinTradeUsd && t.ts > from && t.ts <= now + 5000).sort((a, b) => a.ts - b.ts);
  let sells = 0;
  let buys = 0;
  let sellUsd = 0;
  let buyUsd = 0;
  for (const t of counted) {
    if (t.side === 'sell') {
      sells++;
      sellUsd += t.usd;
    } else {
      buys++;
      buyUsd += t.usd;
    }
  }
  let streak: FlowStreak | null = null;
  for (let i = counted.length - 1; i >= 0; i--) {
    const t = counted[i]!;
    if (!streak) streak = { side: t.side, count: 0, usd: 0 };
    else if (t.side !== streak.side) break;
    streak.count++;
    streak.usd += t.usd;
  }
  if (streak) streak.usd = round(streak.usd, 2);
  const newestTs = counted.length ? counted[counted.length - 1]!.ts : 0;
  const base = { sells, buys, sellUsd: round(sellUsd, 2), buyUsd: round(buyUsd, 2), newestTs, streak };
  if (streak && streak.count >= cfg.flowTriggerCount) {
    return { ...base, signal: streak.side === 'sell' ? 'buy' : 'sell', trigger: 'streak', avgTriggerUsd: streak.usd / streak.count };
  }
  if (sells >= cfg.flowTriggerCount && sellUsd >= cfg.flowDominance * buyUsd) return { ...base, signal: 'buy', trigger: 'wave', avgTriggerUsd: sellUsd / sells };
  if (buys >= cfg.flowTriggerCount && buyUsd >= cfg.flowDominance * sellUsd) return { ...base, signal: 'sell', trigger: 'wave', avgTriggerUsd: buyUsd / buys };
  return { ...base, signal: null, trigger: null, avgTriggerUsd: 0 };
}
```

- **`flowTriggerText()` — opis sygnału do panelu** (server/src/engine/trading.ts, linie 235–240)

```ts
export function flowTriggerText(flow: FlowRead): string {
  const sell = flow.signal === 'buy';
  if (flow.trigger === 'idle') return `bezczynność — reaguję mimo braku normalnego sygnału (${flow.avgTriggerUsd.toFixed(2)} USD)`;
  if (flow.trigger === 'streak' && flow.streak) return `${tradesWord(flow.streak.count, flow.streak.side)} z rzędu (${flow.streak.usd.toFixed(2)} USD)`;
  return sell ? `fala sprzedaży: ${flow.sells} × razem ${flow.sellUsd.toFixed(2)} USD` : `fala kupna: ${flow.buys} × razem ${flow.buyUsd.toFixed(2)} USD`;
}
```

- **`evaluateFlowEntry()` — decyzja o kupnie i kwota (to wywołuje silnik)** (server/src/engine/trading.ts, linie 257–277)

```ts
export function evaluateFlowEntry(ctx: { flow: FlowRead; snapshot: MarketSnapshot | null; openPositions: Position[]; lastBuyAt: number | null; now: number; cfg: TradingConfig; rng?: () => number }): EntryDecision {
  const { flow, snapshot, cfg, now } = ctx;
  if (!snapshot) return { action: 'skip', reason: 'brak danych rynkowych' };
  if (ctx.openPositions.length >= cfg.maxOpenPositions) return { action: 'skip', reason: 'limit otwartych pozycji' };
  if (ctx.lastBuyAt && now - ctx.lastBuyAt < cfg.buyCooldownSeconds * 1000) {
    const left = Math.ceil((cfg.buyCooldownSeconds * 1000 - (now - ctx.lastBuyAt)) / 1000);
    return { action: 'skip', reason: `cooldown (${left} s)` };
  }
  if (snapshot.liquidityUsd < cfg.minLiquidityUsd) return { action: 'skip', reason: `płynność ${Math.round(snapshot.liquidityUsd)} USD poniżej minimum ${cfg.minLiquidityUsd} USD` };
  if (flow.signal !== 'buy') return { action: 'skip', reason: flowWaitReason(flow, cfg) };
  const rng = ctx.rng ?? Math.random;
  let usd: number;
  if (cfg.tradeSizing === 'fixed') usd = cfg.fixedTradeUsd;
  else {
    const top = Math.min(cfg.maxTradeUsd, Math.max(cfg.minTradeUsd, flow.avgTriggerUsd));
    usd = round(cfg.minTradeUsd + rng() * (top - cfg.minTradeUsd), 2);
  }
  usd = Math.min(cfg.maxTradeUsd, Math.max(cfg.minTradeUsd, usd));
  const n = flow.trigger === 'streak' && flow.streak ? flow.streak.count : flow.sells;
  return { action: 'buy', usd, reason: `strategy:entry:counterflow:${n}_sells` };
}
```

- **`evaluateFlowExit()` — TP/SL, twardy SL, maks. czas trzymania** (server/src/engine/trading.ts, linie 345–355)

```ts
export function evaluateFlowExit(ctx: { position: Position; priceSol: number; levels: DynamicLevels; now: number; cfg: TradingConfig }): string | null {
  const { position, cfg, levels } = ctx;
  const pnl = positionPnlPct(position, ctx.priceSol);
  const heldSec = (ctx.now - position.openedAt) / 1000;
  if (cfg.hardStopLossPct > 0 && pnl <= -cfg.hardStopLossPct) return 'strategy:exit:hard_stop_loss';
  if (heldSec < cfg.minHoldSeconds) return null;
  if (pnl >= levels.takeProfitPct * exitLevelJitter(position.id, 1)) return 'strategy:exit:dynamic_take_profit';
  if (pnl <= -levels.stopLossPct * exitLevelJitter(position.id, 2)) return 'strategy:exit:dynamic_stop_loss';
  if (cfg.maxHoldSeconds > 0 && heldSec >= cfg.maxHoldSeconds * maxHoldJitter(position.id)) return 'strategy:exit:max_hold_time';
  return null;
}
```

- **`pickFlowExit()` — którą pozycję sprzedać na sygnał Kontry** (server/src/engine/trading.ts, linie 357–366)

```ts
export function pickFlowExit(ctx: { positions: Position[]; priceSol: number; now: number; cfg: TradingConfig; levelsFor: (p: Position) => DynamicLevels }): Position | null {
  let best: { p: Position; pnl: number } | null = null;
  for (const p of ctx.positions) {
    if ((ctx.now - p.openedAt) / 1000 < ctx.cfg.minHoldSeconds) continue;
    const pnl = positionPnlPct(p, ctx.priceSol);
    if (pnl < ctx.levelsFor(p).exitCostPct + 0.3) continue; // mniejszy próg minimalnego zysku – szybciej zamykamy
    if (!best || pnl > best.pnl) best = { p, pnl };
  }
  return best?.p ?? null;
}
```

- **`pickCooldownSeconds()` — losowany odstęp między zakupami** (server/src/engine/trading.ts, linie 119–123)

```ts
export function pickCooldownSeconds(cfg: TradingConfig, rng: () => number = Math.random): number {
  const { buyCooldownSeconds: min, buyCooldownMaxSeconds: max } = cfg;
  if (max <= min) return min;
  return Math.round(min + rng() * (max - min));
}
```

- **`pickFlowDominance()` — losowany próg przewagi strony** (server/src/engine/trading.ts, linie 125–129)

```ts
export function pickFlowDominance(cfg: TradingConfig, rng: () => number = Math.random): number {
  const { flowDominance: min, flowDominanceMax: max } = cfg;
  if (max <= min) return min;
  return round(min + rng() * (max - min), 2);
}
```

## 3. Kupno i sprzedaż

