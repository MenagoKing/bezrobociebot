# SolDesk — kod pętli decyzyjnej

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

- **`BotEngine.fanOutBuys()` — zakupy na wolnych portfelach po sygnale wejścia** (server/src/engine/trading.ts, linie 1276–1335)

```ts
  /**
   * Wachlarz zakupów: gdy jest sygnał wejścia, otwiera pozycje na części wolnych portfeli — nie tylko na jednym,
   * ale też nie zawsze na wszystkich naraz (losowy udział za każdym sygnałem, patrz niżej), żeby fale nie miały
   * zawsze tego samego, maksymalnego rozmiaru. Pominięte teraz portfele dostaną szansę przy kolejnym sygnale.
   * `decide` jest wywoływane raz na próbę (każda losuje nową kwotę); pierwsza próba ma już potwierdzony cooldown
   * i scenariusz/sygnał, więc kolejne mogą je pomijać (patrz wywołujący). Ten sam portfel nigdy nie dostaje dwóch
   * zleceń naraz — kolejka serializuje per portfel.
   */
  private fanOutBuys(ctx: {
    session: SessionRecord;
    open: Position[];
    snapshot: MarketSnapshot;
    stats: SessionStats;
    busyWalletIds: Set<number>;
    tactic: TradingConfig;
    decide: () => EntryDecision;
  }): { opened: number; lastReason: string | null; lastUsd: number; lastWalletId: number | null } {
    const { queue, risk } = this.d;
    let opened = 0;
    let lastReason: string | null = null;
    let lastUsd = 0;
    let lastWalletId: number | null = null;
    // przy wielu wolnych portfelach na sygnał reaguje tylko losowa ich część (30-90%) — inaczej każda fala
    // miałaby zawsze ten sam, maksymalny rozmiar (wszystkie naraz), co wygląda sztucznie/zrobotyzowanie.
    // Przy małej liczbie portfeli (typowy przypadek: 1-3) reagują zawsze wszystkie — nie ma czego rozbijać,
    // a losowe pominięcie jedynego portfela zablokowałoby bota mimo poprawnego sygnału.
    const free = this.d.getWallets(ctx.session).filter((w) => !ctx.busyWalletIds.has(w.id));
    const participationRate = free.length > 3 ? 0.3 + Math.random() * 0.6 : 1;
    const participantIds = new Set(free.filter(() => Math.random() < participationRate).map((w) => w.id));
    for (;;) {
      const decision = ctx.decide();
      if (decision.action === 'skip') {
        if (opened === 0) lastReason = decision.reason;
        break;
      }
      const wallets = this.d.getWallets(ctx.session).filter((w) => participantIds.has(w.id) && !ctx.busyWalletIds.has(w.id));
      if (!wallets.length) break;
      // cel wolumenu 24h (patrz volumeTarget.ts): im dalej od celu, tym większe zlecenia i krótszy odstęp między nimi
      const { sizeMul, cooldownMul } = getVolumeTargetMultiplier(ctx.tactic, ctx.session.tokenAddress);
      this.volumeTargetCooldownMul = cooldownMul;
      // nie przekraczaj globalnych limitów kwoty transakcji — inaczej duży sizeMul tylko odrzucałby zlecenie w checkBuy
      const adjustedUsd = Math.min(ctx.tactic.maxTradeUsd, Math.max(ctx.tactic.minTradeUsd, decision.usd * sizeMul));
      const check = risk.checkBuyOnWallets({ session: ctx.session, usd: adjustedUsd, solUsd: ctx.snapshot.solUsd, stats: ctx.stats, openPositions: ctx.open, wallets, manual: false });
      if (!check.ok) {
        if (opened === 0) lastReason = `ryzyko: ${check.reason}`;
        break;
      }
      ctx.busyWalletIds.add(check.walletId);
      // pierwszy zakup w fali reaguje od razu (szybka reakcja na sygnał); kolejne w tej samej fali startują
      // z losowym opóźnieniem — bez tego wszystkie portfele otwierałyby pozycje co do milisekundy, a potem
      // (mając ten sam moment otwarcia) tak samo razem dobijałyby do maks. czasu trzymania
      const notBeforeMs = opened === 0 ? 0 : Math.round(Math.random() * ENTRY_SPREAD_MS);
      queue.enqueue({ sessionId: ctx.session.id, side: 'buy', walletId: check.walletId, valueSol: check.valueSol, reason: decision.reason, notBeforeMs });
      opened++;
      lastReason = decision.reason;
      lastUsd = adjustedUsd;
      lastWalletId = check.walletId;
    }
    return { opened, lastReason, lastUsd, lastWalletId };
  }
```

- **`RiskManager.checkBuy()` — bramka ryzyka przed każdym zakupem** (server/src/engine/trading.ts, linie 566–607)

```ts
  checkBuy(p: BuyParams & { walletId: number; balanceSol: number | null; pendingBuyValueSol?: number; pendingOrderCount?: number; pendingBuyCount?: number }): RiskResult {
    const cfg = this.settings.get();
    const { trading: t, risk: r } = cfg;
    const allowedStatus = p.manual ? ['running', 'paused'] : ['running'];
    if (!allowedStatus.includes(p.session.status)) return { ok: false, reason: `sesja w stanie ${p.session.status}` };
    // bez znanego salda limity strat liczyłyby się od fałszywego kapitału (wynik ≥ 0) — nie otwieramy nowych pozycji
    if (p.stats.balanceKnown === false) return { ok: false, reason: 'saldo portfeli nieznane (RPC) — nowe zakupy wstrzymane do odczytu salda' };
    if (!(p.solUsd > 0)) return { ok: false, reason: 'brak kursu waluty natywnej w USD' };
    if (p.usd < t.minTradeUsd) return { ok: false, reason: `kwota poniżej minimum ${t.minTradeUsd} USD` };
    if (p.usd > t.maxTradeUsd) return { ok: false, reason: `kwota powyżej maksimum ${t.maxTradeUsd} USD` };
    if (p.openPositions.length + (p.pendingBuyCount ?? 0) >= t.maxOpenPositions) return { ok: false, reason: 'limit otwartych pozycji' };

    const breach = this.checkLimits(p.stats);
    if (breach) return { ok: false, reason: breach };

    if (this.repo.countTrades(p.session.id) + (p.pendingOrderCount ?? 0) >= r.maxTradesPerSession) return { ok: false, reason: 'limit transakcji w sesji' };
    if (this.repo.countTrades(p.session.id, Date.now() - 3600_000) + (p.pendingOrderCount ?? 0) >= r.maxTradesPerHour) {
      return { ok: false, reason: 'limit transakcji na godzinę' };
    }

    const deployedUsd = (p.openPositions.reduce((a, x) => a + x.costSol, 0) + (p.pendingBuyValueSol ?? 0)) * p.solUsd;
    if (deployedUsd + p.usd > r.maxDeployedUsd + 1e-9) {
      return { ok: false, reason: `limit kapitału w pozycjach (${r.maxDeployedUsd} USD)` };
    }
    const equityUsd = p.stats.currentCapital.usd;
    if (equityUsd > 0 && ((deployedUsd + p.usd) / equityUsd) * 100 > r.maxDeployedPctOfEquity + 1e-9) {
      return { ok: false, reason: `limit ${r.maxDeployedPctOfEquity}% kapitału w pozycjach` };
    }

    const valueSol = p.usd / p.solUsd;
    if (p.balanceSol === null) return { ok: false, reason: 'nieznane saldo portfela' };
    const chain = p.session.chain;
    const sym = p.session.nativeSymbol;
    const required = valueSol + this.chains.networkFeeEstimate(chain) + this.chains.firstBuyRent(p.session, !this.repo.walletHasPosition(p.session.id, p.walletId)) + this.chains.gasReserve(chain);
    if (required > p.balanceSol + 1e-12) {
      return {
        ok: false,
        reason: `niewystarczające saldo portfela${p.walletId ? ` #${p.walletId}` : ''}: potrzeba ${required.toFixed(6)} ${sym} (z opłatami i rezerwą), dostępne ${p.balanceSol.toFixed(6)} ${sym}`,
      };
    }
    return { ok: true, valueSol, walletId: p.walletId };
  }
```

- **`OrderQueue.enqueue()` — dodanie zlecenia do kolejki** (server/src/engine/trading.ts, linie 660–696)

```ts
  /**
   * Kupno: `walletId` wskazuje portfel, z którego kupić (domyślnie główny).
   * Sprzedaż: portfel zawsze wynika z pozycji — tokeny są na portfelu, który ją otworzył.
   */
  enqueue(o: {
    sessionId: number;
    side: OrderSide;
    walletId?: number;
    valueSol?: number | null;
    positionId?: number | null;
    reason: string;
    priority?: number;
    /** Opóźnia start wykonania (nie samo zapisanie) — do rozkładania wachlarza zakupów na kilku portfelach w czasie. */
    notBeforeMs?: number;
  }): Order {
    let walletId = o.walletId ?? MAIN_WALLET_ID;
    if (o.side === 'sell' && o.positionId) {
      const dup = this.d.repo
        .listOrders({ sessionId: o.sessionId, statuses: ['pending', 'executing'] })
        .find((x) => x.side === 'sell' && x.positionId === o.positionId);
      if (dup) return dup;
      walletId = this.d.repo.getPosition(o.positionId)?.walletId ?? walletId;
    }
    const order = this.d.repo.createOrder({
      sessionId: o.sessionId,
      walletId,
      side: o.side,
      valueSol: o.valueSol ?? null,
      positionId: o.positionId ?? null,
      reason: o.reason,
      priority: o.priority,
      notBeforeMs: o.notBeforeMs,
    });
    this.d.bus.emit('order.updated', order);
    this.kick();
    return order;
  }
```

- **`OrderQueue.dispatch()` — wybór zleceń do wykonania (serializacja per portfel)** (server/src/engine/trading.ts, linie 717–753)

```ts
  /**
   * Odpala wykonanie dla każdego wolnego portfela z gotowym zleceniem — niezależne portfele równolegle
   * (do MAX_CONCURRENT_ORDERS naraz), ten sam portfel zawsze tylko jedno zlecenie na raz. Zastępuje dawną
   * jedną globalną kolejkę sekwencyjną: kilkadziesiąt portfeli może handlować naraz zamiast czekać w rzędzie.
   */
  private dispatch(): void {
    if (this.dispatching) return; // ktoś już odpala nową pracę w tym samym przebiegu — doda ją ten sam przebieg
    this.dispatching = true;
    try {
      if (this.wakeTimer) {
        clearTimeout(this.wakeTimer);
        this.wakeTimer = null;
      }
      if (this.busy.size < MAX_CONCURRENT_ORDERS) {
        const ready = this.d.repo.nextPendingOrdersByWallet(Date.now());
        for (const order of ready) {
          if (this.busy.size >= MAX_CONCURRENT_ORDERS) break;
          const key = this.key(order.sessionId, order.walletId);
          if (this.busy.has(key) || this.reconciling.has(key)) continue;
          this.busy.add(key);
          void this.execute(order).finally(() => {
            this.busy.delete(key);
            this.kick(); // portfel wolny — sprawdź, czy ma kolejne zlecenie (albo inny portfel czeka)
          });
        }
      }
      // zlecenia gotowe już teraz, ale czekające na zajęty portfel, ruszą przy kick() po zakończeniu tamtego zlecenia
      // (finally w execute, koniec uzgadniania) — timer tylko na przyszłe terminy, bez pętli co 50 ms w tle
      const now = Date.now();
      const at = this.d.repo.nextPendingAttemptAt(now);
      if (at !== null) this.wakeTimer = setTimeout(() => this.kick(), Math.max(50, at - now));
    } catch (err) {
      this.d.errors.record('orders.loop', err);
    } finally {
      this.dispatching = false;
    }
  }
```

- **`OrderQueue.execute()` — wykonanie zlecenia i zapis do księgi** (server/src/engine/trading.ts, linie 775–840)

```ts
  private async execute(pending: Order): Promise<void> {
    const { repo, bus, errors, settings, getExecutor } = this.d;
    const session = repo.getSession(pending.sessionId);
    const token = session ? repo.getSessionToken(session.id) : null;
    if (!session || !token || !EXECUTABLE_SESSION.has(session.status)) {
      this.cancel(pending, 'sesja nieaktywna');
      return;
    }
    const position = pending.positionId ? repo.getPosition(pending.positionId) : null;
    if (pending.side === 'sell' && (!position || position.status !== 'open')) {
      this.cancel(pending, 'pozycja już zamknięta');
      return;
    }
    let order = repo.updateOrder(pending.id, { status: 'executing', attempts: pending.attempts + 1 });
    bus.emit('order.updated', order);
    const executor = getExecutor(session);
    /** podpis wysłany w TEJ próbie (nie w poprzedniej, wygasłej) — tylko on może jeszcze trafić do sieci */
    let submitted: string | null = null;
    const hooks = {
      onSubmitted: (sig: string, meta?: TxMeta) => {
        submitted = sig;
        order = repo.updateOrder(order.id, { txSignature: sig, txMeta: meta ?? null });
        bus.emit('order.updated', order);
      },
    };
    try {
      const ctx = { session, token, walletId: order.walletId, firstBuyOnWallet: !repo.walletHasPosition(session.id, order.walletId) };
      let fill: Fill;
      if (order.side === 'buy') {
        if (!order.valueSol || order.valueSol <= 0) throw new Error('Brak kwoty zlecenia kupna');
        fill = await executor.buy(ctx, order.valueSol, hooks);
      } else {
        // ostatnia pozycja na tym portfelu: sprzedaj całe saldo tokena (bez pyłu)
        const isLast = repo.listOpenPositions(session.id).filter((p) => p.walletId === order.walletId).length === 1;
        fill = await executor.sell(ctx, position!, isLast, hooks);
      }
      this.publish(this.apply(order, fill));
    } catch (err) {
      // na pewno niewykonana (anulowana zamiennikiem): sprzedaż ponawiamy, kupna nie — jego sygnał jest już nieaktualny
      const retryable = err instanceof RetryableError || (err instanceof NotExecutedError && order.side === 'sell');
      const max = settings.get().risk.maxOrderRetries;
      const message = errorMessage(err);
      if (err instanceof UncertainExecutionError && submitted) {
        // transakcja wysłana, ale wynik nieznany (brak potwierdzenia, nieczytelna transakcja) — mogła się wykonać.
        // Oznaczenie jako nieudane gubiłoby pozycję (kupno) albo zostawiało „otwartą” pozycję bez tokenów (sprzedaż),
        // a ponowienie groziłoby podwójnym zleceniem. Zlecenie zostaje w toku i blokuje portfel do uzgodnienia z siecią.
        order = repo.updateOrder(order.id, { error: `wynik niepewny — uzgadniam z siecią: ${message}` });
        bus.emit('order.updated', order);
        errors.record('orders', err, { level: 'warn', context: { orderId: order.id, side: order.side, tx: submitted } });
        this.startReconcile(order, Date.now() + this.reconcileCfg().windowMs);
        return;
      }
      if (retryable && order.attempts < max) {
        order = repo.updateOrder(order.id, {
          status: 'pending',
          error: message,
          nextAttemptAt: Date.now() + 1000 * 2 ** order.attempts,
        });
        errors.record('orders', err, { level: 'warn', context: { orderId: order.id, side: order.side, attempt: order.attempts } });
      } else {
        order = repo.updateOrder(order.id, { status: 'failed', error: message });
        errors.record('orders', err, { context: { orderId: order.id, side: order.side, attempts: order.attempts } });
      }
      bus.emit('order.updated', order);
    }
  }
```

- **`PaperExecutor.buy()` (symulacja)** (server/src/execution/paperExecutor.ts, linie 37–55)

```ts
  async buy(ctx: ExecContext, valueSol: number): Promise<Fill> {
    await sleep(250 + Math.random() * 450); // symulowane opóźnienie sieci
    const t = this.settings.get().trading;
    const market = this.currentPrice();
    const fillPrice = market * (1 + t.paperSlippagePct / 100);
    const feeSol = valueSol * (t.paperPlatformFeePct / 100);
    const amount = (valueSol - feeSol) / fillPrice;
    return {
      amount,
      decimals: 6,
      valueSol,
      feeSol,
      networkFeeSol: this.networkFee(ctx.session.chain),
      rentSol: this.chains.firstBuyRent(ctx.session, ctx.firstBuyOnWallet),
      priceSol: valueSol / amount,
      marketPriceSol: market,
      txSignature: null,
    };
  }
```

- **`PaperExecutor.sell()` (symulacja)** (server/src/execution/paperExecutor.ts, linie 57–76)

```ts
  async sell(ctx: ExecContext, position: Position): Promise<Fill> {
    await sleep(250 + Math.random() * 450);
    const t = this.settings.get().trading;
    const market = this.currentPrice();
    const fillPrice = market * (1 - t.paperSlippagePct / 100);
    const gross = position.amount * fillPrice;
    const feeSol = gross * (t.paperPlatformFeePct / 100);
    const valueSol = gross - feeSol;
    return {
      amount: position.amount,
      decimals: position.decimals,
      valueSol,
      feeSol,
      networkFeeSol: this.networkFee(ctx.session.chain),
      rentSol: 0,
      priceSol: valueSol / position.amount,
      marketPriceSol: market,
      txSignature: null,
    };
  }
```

- **`JupiterExecutor.buy()` (Solana live)** (server/src/execution/jupiterExecutor.ts, linie 143–150)

```ts
  async buy(ctx: ExecContext, valueSol: number, hooks: ExecHooks): Promise<Fill> {
    const kp = this.getKeypair(ctx.walletId);
    const lamports = Math.floor(valueSol * 1e9);
    if (lamports <= 0) throw new Error('Kwota zakupu jest zbyt mała');
    const quote = await this.quote(WSOL_MINT, ctx.token.address, String(lamports));
    const signature = await this.swapAndConfirm(quote, kp, hooks);
    return this.parseFill(await this.loadTx(signature), kp.address, ctx.token.address, 'buy', signature);
  }
```

- **`JupiterExecutor.sell()` (Solana live)** (server/src/execution/jupiterExecutor.ts, linie 152–161)

```ts
  async sell(ctx: ExecContext, position: Position, isLastPosition: boolean, hooks: ExecHooks): Promise<Fill> {
    const kp = this.getKeypair(ctx.walletId);
    const balance = await this.rpc.getTokenBalance(kp.address, ctx.token.address);
    if (balance.raw === 0n) throw new Error('Brak tokenów w portfelu do sprzedaży');
    let raw = BigInt(Math.floor(position.amount * 10 ** balance.decimals));
    if (isLastPosition || raw > balance.raw) raw = balance.raw; // ostatnia pozycja: sprzedaj całość (bez pyłu)
    const quote = await this.quote(ctx.token.address, WSOL_MINT, raw.toString());
    const signature = await this.swapAndConfirm(quote, kp, hooks);
    return this.parseFill(await this.loadTx(signature), kp.address, ctx.token.address, 'sell', signature);
  }
```

- **`EvmExecutor.buy()` (EVM live)** (server/src/execution/evmExecutor.ts, linie 284–302)

```ts
  async buy(ctx: ExecContext, valueSol: number, hooks: ExecHooks): Promise<Fill> {
    const chain = ctx.token.chain;
    const { cfg, base, slippage } = this.quoteParams(chain);
    const account = this.getAccount(ctx.walletId);
    const token = ctx.token.address as Hex;
    const wei = BigInt(Math.floor(valueSol * 1e18));
    if (wei <= 0n) throw new Error('Kwota zakupu jest zbyt mała');
    const quote = await lifiQuote(base, this.lifiApiKey(), { chainId: cfg.chainId, fromToken: EVM_NATIVE, toToken: token, amount: wei, from: account.address, slippage });
    checkQuote(quote, { chainId: cfg.chainId, from: account.address, expectValue: wei, allowlist: cfg.routerAllowlist, needsApproval: false });
    const pre = await this.balances(chain, account.address, token);
    const tx = quote.transactionRequest;
    const receipt = await this.sendTx(
      chain,
      account,
      { to: tx.to as Hex, data: tx.data as Hex, value: wei, gas: tx.gasLimit ? BigInt(tx.gasLimit) : undefined },
      hooks.onSubmitted,
    );
    return this.fillFromReceipt(chain, account.address, token, receipt, 'buy', 0n, pre);
  }
```

- **`EvmExecutor.sell()` (EVM live)** (server/src/execution/evmExecutor.ts, linie 304–334)

```ts
  async sell(ctx: ExecContext, position: Position, isLastPosition: boolean, hooks: ExecHooks): Promise<Fill> {
    const chain = ctx.token.chain;
    const { cfg, base, slippage } = this.quoteParams(chain);
    const account = this.getAccount(ctx.walletId);
    const token = ctx.token.address as Hex;
    const decimals = await this.decimals(chain, token);
    const start = await this.balances(chain, account.address, token);
    if (start.token === 0n) throw new Error('Brak tokenów w portfelu do sprzedaży');
    let raw = BigInt(Math.floor(position.amount * 10 ** decimals));
    if (isLastPosition || raw > start.token) raw = start.token; // ostatnia pozycja: całość (bez pyłu)

    const quote = await lifiQuote(base, this.lifiApiKey(), { chainId: cfg.chainId, fromToken: token, toToken: EVM_NATIVE, amount: raw, from: account.address, slippage });
    checkQuote(quote, { chainId: cfg.chainId, from: account.address, expectValue: 0n, allowlist: cfg.routerAllowlist, needsApproval: true });
    const spender = quote.estimate.approvalAddress as Hex;
    const pub = this.clients.public(chain);
    const allowance = (await pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [account.address, spender] })) as bigint;
    let extraGasWei = 0n;
    if (allowance < raw) {
      const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, raw] });
      extraGasWei = receiptGasCost(await this.sendTx(chain, account, { to: token, data, value: 0n }));
    }
    const pre = await this.balances(chain, account.address, token);
    const tx = quote.transactionRequest;
    const receipt = await this.sendTx(
      chain,
      account,
      { to: tx.to as Hex, data: tx.data as Hex, value: 0n, gas: tx.gasLimit ? BigInt(tx.gasLimit) : undefined },
      hooks.onSubmitted,
    );
    return this.fillFromReceipt(chain, account.address, token, receipt, 'sell', extraGasWei, pre);
  }
```

## 4. Odniesienia do `useAdaptiveStrategy`, `adaptive*`, `antiPattern*`

- **Schemat ustawień (obecny kod) — `server/src/config/schema.ts`** (server/src/config/schema.ts, linie 57–87)

```ts
    useAdaptiveStrategy: z.boolean().optional(),

    adaptiveVolatilityHigh: z.number().min(0).max(1000).optional(),
    adaptiveVolatilityLow: z.number().min(0).max(1000).optional(),
    adaptiveCooldownMultiplierLowVol: z.number().min(0).max(10).optional(),
    adaptiveCooldownMultiplierHighVol: z.number().min(0).max(10).optional(),
    adaptiveFlowTriggerDecrementHighVol: z.number().min(0).max(100).optional(),
    adaptiveFlowTriggerIncrementLowVol: z.number().min(0).max(100).optional(),
    adaptiveFlowDominanceMultiplierHighVol: z.number().min(0).max(10).optional(),
    adaptiveFlowDominanceMultiplierLowVol: z.number().min(0).max(10).optional(),
    adaptiveMaxTradeUsdMultiplierHighVolRatio: z.number().min(0).max(10).optional(),
    adaptiveMinTradeUsdMultiplierHighVolRatio: z.number().min(0).max(10).optional(),
    adaptiveCooldownMultiplierStrongBullish: z.number().min(0).max(10).optional(),
    adaptiveFlowTriggerIncrementBearish: z.number().min(0).max(100).optional(),
    adaptiveLiquidityMaxPositionRatio: z.number().min(0).max(1).optional(),
    adaptiveIdleThresholdSeconds: z.number().min(0).max(86_400).optional(),
    adaptiveIdleMinTrades: z.number().min(0).max(1000).optional(),

    antiPatternWindow: z.number().min(0).max(1000).optional(),
    antiPatternAllBuysSkipProb: z.number().min(0).max(1).optional(),
    antiPatternRegularIntervalSkipProb: z.number().min(0).max(1).optional(),
    antiPatternCvThreshold: z.number().min(0).max(10).optional(),

    positionSizeVolatilityHigh: z.number().min(0).max(1000).optional(),
    positionSizeVolatilityLow: z.number().min(0).max(1000).optional(),
    positionSizeMultiplierHighVol: z.number().min(0).max(10).optional(),
    positionSizeMultiplierLowVol: z.number().min(0).max(10).optional(),

    staggerDelayMultiplier: z.number().min(0).max(10).optional(),

    backtestCapitalFraction: z.number().min(0).max(1).optional(),
```

- **Wartości domyślne (obecny kod) — `server/src/config/schema.ts`** (server/src/config/schema.ts, linie 280–310)

```ts
    useAdaptiveStrategy: false,

    adaptiveVolatilityHigh: 15,
    adaptiveVolatilityLow: 4,
    adaptiveCooldownMultiplierLowVol: 1.3,
    adaptiveCooldownMultiplierHighVol: 0.8,
    adaptiveFlowTriggerDecrementHighVol: 1,
    adaptiveFlowTriggerIncrementLowVol: 2,
    adaptiveFlowDominanceMultiplierHighVol: 0.8,
    adaptiveFlowDominanceMultiplierLowVol: 1.4,
    adaptiveMaxTradeUsdMultiplierHighVolRatio: 1.5,
    adaptiveMinTradeUsdMultiplierHighVolRatio: 0.9,
    adaptiveCooldownMultiplierStrongBullish: 0.7,
    adaptiveFlowTriggerIncrementBearish: 1,
    adaptiveLiquidityMaxPositionRatio: 0.02,
    adaptiveIdleThresholdSeconds: 300,
    adaptiveIdleMinTrades: 3,

    antiPatternWindow: 10,
    antiPatternAllBuysSkipProb: 0.3,
    antiPatternRegularIntervalSkipProb: 0.6,
    antiPatternCvThreshold: 0.15,

    positionSizeVolatilityHigh: 20,
    positionSizeVolatilityLow: 5,
    positionSizeMultiplierHighVol: 0.7,
    positionSizeMultiplierLowVol: 1.2,

    staggerDelayMultiplier: 0.5,

    backtestCapitalFraction: 0.1,
```

- **Typy (obecny kod) — `shared/types.ts`** (shared/types.ts, linie 210–247)

```ts
  // --- Adaptacyjna strategia: master switch ---
  /** włącza adaptacyjne progi, anty-detekcję wzorców i sizing pozycji zależny od zmienności */
  useAdaptiveStrategy?: boolean;                // default false

  // --- Adaptive thresholds ---
  adaptiveVolatilityHigh?: number;               // default 15
  adaptiveVolatilityLow?: number;                // default 4
  adaptiveCooldownMultiplierLowVol?: number;     // default 1.3
  adaptiveCooldownMultiplierHighVol?: number;    // default 0.8
  adaptiveFlowTriggerDecrementHighVol?: number;  // default 1
  adaptiveFlowTriggerIncrementLowVol?: number;   // default 2
  adaptiveFlowDominanceMultiplierHighVol?: number; // default 0.8
  adaptiveFlowDominanceMultiplierLowVol?: number;  // default 1.4
  adaptiveMaxTradeUsdMultiplierHighVolRatio?: number; // default 1.5
  adaptiveMinTradeUsdMultiplierHighVolRatio?: number; // default 0.9
  adaptiveCooldownMultiplierStrongBullish?: number;   // default 0.7
  adaptiveFlowTriggerIncrementBearish?: number;       // default 1
  adaptiveLiquidityMaxPositionRatio?: number;         // default 0.02
  adaptiveIdleThresholdSeconds?: number;              // default 300
  adaptiveIdleMinTrades?: number;                     // default 3

  // --- Anti-pattern detection ---
  antiPatternWindow?: number;                   // default 10
  antiPatternAllBuysSkipProb?: number;          // default 0.3
  antiPatternRegularIntervalSkipProb?: number;  // default 0.6
  antiPatternCvThreshold?: number;              // default 0.15

  // --- Position sizing ---
  positionSizeVolatilityHigh?: number;          // default 20
  positionSizeVolatilityLow?: number;           // default 5
  positionSizeMultiplierHighVol?: number;       // default 0.7
  positionSizeMultiplierLowVol?: number;        // default 1.2

  // --- Multi-portfolio stagger ---
  staggerDelayMultiplier?: number;              // default 0.5

  // --- Backtest ---
  backtestCapitalFraction?: number;             // default 0.1
```

- **Funkcje adaptacyjne z ostatniego commita (HEAD) — `server/src/engine/trading.ts`; nigdzie niewywoływane** (server/src/engine/trading.ts @ HEAD, linie 366–694)

```ts
// ======================================================================================
// AGRESYWNE FUNKCJE ADAPTACYJNE – zoptymalizowane pod maksymalny zysk
// ======================================================================================

export function gammaDelay(shape: number, scale: number, rng: () => number = Math.random): number {
  if (shape < 1) {
    while (true) {
      const u = rng();
      const v = rng();
      const x = Math.pow(u, 1 / shape);
      const y = Math.pow(v, 1 / (1 - shape));
      if (x + y <= 1) {
        const e = -Math.log(rng());
        return scale * (x / (x + y)) * e;
      }
    }
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (true) {
    let x: number;
    while (true) {
      x = normalRandom(rng);
      const v = 1 + c * x;
      if (v > 0) break;
    }
    const v = Math.pow(1 + c * x, 3);
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return scale * d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return scale * d * v;
  }
}

function normalRandom(rng: () => number = Math.random): number {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

export function humanizedCooldown(baseSeconds: number, variability = 2, rng?: () => number): number {
  const r = rng ?? Math.random;
  const delay = gammaDelay(variability, baseSeconds / variability, r);
  return Math.round(Math.max(baseSeconds * 0.3, delay)); // agresywnie: minimum 30% bazowego
}

// Agresywne domyślne progi – wbudowane, nie trzeba ich ustawiać w UI
export function adaptiveThresholds(ctx: {
  analysis: MarketAnalysis | null;
  snapshot: MarketSnapshot | null;
  recentTrades: readonly FlowTrade[];
  now: number;
  cfg: TradingConfig;
}): AdaptiveConfig {
  const { cfg, analysis, snapshot, recentTrades } = ctx;

  // Agresywne domyślne wartości – zastępują fallbacki
  const volHigh = cfg.adaptiveVolatilityHigh ?? 10;    // niższy próg wysokiej zmienności → częściej agresywnie
  const volLow = cfg.adaptiveVolatilityLow ?? 2;       // niższy próg niskiej zmienności → dalej agresywnie
  const cooldownMultLowVol = cfg.adaptiveCooldownMultiplierLowVol ?? 0.7;   // skracamy cooldown w niskiej zmienności
  const cooldownMultHighVol = cfg.adaptiveCooldownMultiplierHighVol ?? 0.4; // bardzo krótki cooldown w wysokiej zmienności
  const flowTrigDecHighVol = cfg.adaptiveFlowTriggerDecrementHighVol ?? 2;  // zmniejszamy wymaganą liczbę transakcji
  const flowTrigIncLowVol = cfg.adaptiveFlowTriggerIncrementLowVol ?? 0;    // nie zwiększamy wymagań w niskiej zmienności
  const flowDomMultHighVol = cfg.adaptiveFlowDominanceMultiplierHighVol ?? 0.6; // niższa dominacja – szybciej wchodzimy
  const flowDomMultLowVol = cfg.adaptiveFlowDominanceMultiplierLowVol ?? 1.0;   // nie zwiększamy
  const maxTradeUsdMultHighVolRatio = cfg.adaptiveMaxTradeUsdMultiplierHighVolRatio ?? 2.0; // większe pozycje przy wysokim wolumenie
  const minTradeUsdMultHighVolRatio = cfg.adaptiveMinTradeUsdMultiplierHighVolRatio ?? 1.2; // też większe minimum
  const cooldownMultStrongBullish = cfg.adaptiveCooldownMultiplierStrongBullish ?? 0.3;      // jeszcze szybciej w hossie
  const flowTrigIncBearish = cfg.adaptiveFlowTriggerIncrementBearish ?? 0;                    // nie zwiększamy w bessie
  const liquidityMaxPosRatio = cfg.adaptiveLiquidityMaxPositionRatio ?? 0.05;                 // większy udział w płynności
  const idleThresholdSec = cfg.adaptiveIdleThresholdSeconds ?? 120;                           // krótszy czas do uznania za idle
  const idleMinTrades = cfg.adaptiveIdleMinTrades ?? 2;                                       // mniej transakcji do wyjścia z idle

  let minTradeUsd = cfg.minTradeUsd;
  let maxTradeUsd = cfg.maxTradeUsd;
  let flowMinTradeUsd = cfg.flowMinTradeUsd;
  let flowTriggerCount = cfg.flowTriggerCount;
  let flowDominance = pickFlowDominance(cfg);
  let buyCooldownSeconds = pickCooldownSeconds(cfg);

  if (analysis && !analysis.insufficientData) {
    const vol = analysis.metrics.volatilityPct;
    const volRatio = analysis.metrics.volumeRatio;

    if (vol > volHigh) {
      flowTriggerCount = Math.max(1, flowTriggerCount - flowTrigDecHighVol); // minimum 1
      flowDominance = Math.max(1.1, flowDominance * flowDomMultHighVol);
      buyCooldownSeconds = Math.round(buyCooldownSeconds * cooldownMultHighVol);
    } else if (vol < volLow) {
      flowTriggerCount = Math.min(5, flowTriggerCount + flowTrigIncLowVol); // nie więcej niż 5
      flowDominance = Math.min(3, flowDominance * flowDomMultLowVol);
      buyCooldownSeconds = Math.round(buyCooldownSeconds * cooldownMultLowVol);
    }

    if (volRatio > 3) { // niższy próg wysokiego wolumenu
      maxTradeUsd = Math.min(cfg.maxTradeUsd * maxTradeUsdMultHighVolRatio, maxTradeUsd * 1.5);
      minTradeUsd = Math.max(cfg.minTradeUsd, minTradeUsd * minTradeUsdMultHighVolRatio);
    }

    if (analysis.scenario === 'AGGRESSIVE_GROWTH') {
      buyCooldownSeconds = Math.round(buyCooldownSeconds * cooldownMultStrongBullish);
    } else if (analysis.scenario === 'DOWNTREND') {
      flowTriggerCount = Math.min(5, flowTriggerCount + flowTrigIncBearish);
    }
  }

  if (snapshot) {
    const liquidityRatio = snapshot.liquidityUsd / Math.max(1, cfg.minLiquidityUsd);
    if (liquidityRatio < 1.5) {
      maxTradeUsd = Math.min(maxTradeUsd, snapshot.liquidityUsd * liquidityMaxPosRatio);
      flowMinTradeUsd = Math.min(flowMinTradeUsd, cfg.flowMinTradeUsd * 0.3); // jeszcze mniejsze transakcje brane pod uwagę
    }
  }

  const recentCount = recentTrades.filter(t => t.ts >= ctx.now - idleThresholdSec * 1000).length;
  if (recentCount < idleMinTrades) {
    flowTriggerCount = Math.max(1, flowTriggerCount - 1);
    flowMinTradeUsd = Math.max(1, flowMinTradeUsd * 0.2);
    buyCooldownSeconds = Math.round(buyCooldownSeconds * 0.3); // bardzo szybko w idle
  }

  return {
    minTradeUsd: round(minTradeUsd, 2),
    maxTradeUsd: round(maxTradeUsd, 2),
    flowMinTradeUsd: round(flowMinTradeUsd, 2),
    flowTriggerCount: Math.round(flowTriggerCount),
    flowDominance: round(flowDominance, 2),
    buyCooldownSeconds: Math.round(buyCooldownSeconds),
  };
}

export interface AdaptiveConfig {
  minTradeUsd: number;
  maxTradeUsd: number;
  flowMinTradeUsd: number;
  flowTriggerCount: number;
  flowDominance: number;
  buyCooldownSeconds: number;
}

export function antiPatternSkip(
  recentActions: { action: 'buy' | 'skip'; timestamp: number }[],
  cfg: TradingConfig,
  rng: () => number = Math.random,
): boolean {
  // W trybie agresywnym wyłączamy anty-detekcję – nie pomija okazji
  return false;
}

export function staggerDelay(
  portfolioIndex: number,
  totalPortfolios: number,
  baseDelayMs: number,
  cfg: TradingConfig,
  rng: () => number = Math.random,
): number {
  if (totalPortfolios <= 1) return 0;
  const mult = cfg.staggerDelayMultiplier ?? 0.2; // mniejsze opóźnienie między portfelami
  const segment = baseDelayMs / totalPortfolios;
  const offset = segment * portfolioIndex + rng() * segment * mult;
  return Math.round(offset);
}

export function adaptivePositionSize(
  baseUsd: number,
  volatilityPct: number,
  liquidityUsd: number,
  cfg: TradingConfig,
): number {
  const volHigh = cfg.positionSizeVolatilityHigh ?? 8;   // niższy próg – szybciej zwiększamy pozycje
  const volLow = cfg.positionSizeVolatilityLow ?? 3;
  const multHighVol = cfg.positionSizeMultiplierHighVol ?? 1.5; // zwiększamy przy wysokiej zmienności
  const multLowVol = cfg.positionSizeMultiplierLowVol ?? 1.0;   // nie zmniejszamy

  let adjusted = baseUsd;
  if (volatilityPct > volHigh) adjusted *= multHighVol;
  else if (volatilityPct < volLow) adjusted *= multLowVol;

  const maxFromLiquidity = liquidityUsd * 0.1; // większy udział w płynności
  adjusted = Math.min(adjusted, maxFromLiquidity);

  adjusted = clamp(adjusted, cfg.minTradeUsd, cfg.maxTradeUsd * 1.5); // pozwalamy na przekroczenie maxTradeUsd o 50%
  return round(adjusted, 2);
}

export function backtestFlow(
  historicalTrades: FlowTrade[],
  cfg: TradingConfig,
  initialCapital: number,
): {
  finalCapital: number;
  trades: number;
  avgPnlPct: number;
  sharpe: number;
  maxDrawdownPct: number;
} {
  const fraction = cfg.backtestCapitalFraction ?? 0.25; // większa frakcja kapitału
  let capital = initialCapital;
  let position: { entryPrice: number; usd: number; timestamp: number } | null = null;
  const pnls: number[] = [];
  let peakCapital = initialCapital;
  let maxDrawdown = 0;
  let tradesCount = 0;
  let consumedTs = 0;

  for (let i = 0; i < historicalTrades.length; i++) {
    const trade = historicalTrades[i]!;
    const now = trade.ts;

    const recent = historicalTrades.slice(0, i + 1);
    const flow = readFlow(recent, { now, consumedTs, cfg });

    if (!position && flow.signal === 'buy') {
      const usd = Math.min(capital * fraction, cfg.maxTradeUsd * 2);
      position = { entryPrice: trade.priceUsd, usd, timestamp: now };
    } else if (position && flow.signal === 'sell') {
      const exitPrice = trade.priceUsd;
      const pnlPct = (exitPrice - position.entryPrice) / position.entryPrice;
      const profit = position.usd * pnlPct;
      capital += profit;
      pnls.push(pnlPct * 100);
      tradesCount++;
      if (capital > peakCapital) peakCapital = capital;
      const drawdown = (peakCapital - capital) / peakCapital;
      if (drawdown > maxDrawdown) maxDrawdown = drawdown;
      position = null;
      consumedTs = now;
    }
  }

  const avgPnl = pnls.length ? pnls.reduce((s, v) => s + v, 0) / pnls.length : 0;
  const stdPnl = pnls.length ? Math.sqrt(pnls.reduce((s, v) => s + (v - avgPnl) ** 2, 0) / pnls.length) : 1;
  const sharpe = stdPnl ? (avgPnl / stdPnl) * Math.sqrt(365) : 0;

  return {
    finalCapital: round(capital, 2),
    trades: tradesCount,
    avgPnlPct: round(avgPnl, 2),
    sharpe: round(sharpe, 2),
    maxDrawdownPct: round(maxDrawdown * 100, 2),
  };
}

// ======================================================================================
// GŁÓWNA FUNKCJA WEJŚCIA – domyślnie w trybie agresywnym
// ======================================================================================

export function evaluateFlowEntryAdaptive(ctx: {
  flow: FlowRead;
  snapshot: MarketSnapshot | null;
  openPositions: Position[];
  lastBuyAt: number | null;
  now: number;
  cfg: TradingConfig;
  analysis: MarketAnalysis | null;
  recentActions: { action: 'buy' | 'skip'; timestamp: number }[];
  recentTrades: readonly FlowTrade[];
  portfolioIndex?: number;
  totalPortfolios?: number;
  rng?: () => number;
}): EntryDecision {
  const { flow, snapshot, cfg, now, analysis, recentTrades } = ctx;
  if (!snapshot) return { action: 'skip', reason: 'brak danych rynkowych' };

  // Jeśli ktoś jawnie wyłączy tryb agresywny (useAdaptiveStrategy === false), użyj starej logiki.
  // W przeciwnym razie – domyślnie agresywnie.
  if (cfg.useAdaptiveStrategy === false) {
    return evaluateFlowEntry({
      flow,
      snapshot,
      openPositions: ctx.openPositions,
      lastBuyAt: ctx.lastBuyAt,
      now,
      cfg,
      rng: ctx.rng,
    });
  }

  const adaptive = adaptiveThresholds({
    analysis,
    snapshot,
    recentTrades,
    now,
    cfg,
  });

  const effectiveCfg: TradingConfig = {
    ...cfg,
    ...adaptive,
  };

  // Mniej restrykcyjne limity
  const maxPositions = cfg.maxOpenPositions ?? 5;
  if (ctx.openPositions.length >= maxPositions) return { action: 'skip', reason: 'limit otwartych pozycji' };
  if (ctx.lastBuyAt && now - ctx.lastBuyAt < effectiveCfg.buyCooldownSeconds * 1000) {
    const left = Math.ceil((effectiveCfg.buyCooldownSeconds * 1000 - (now - ctx.lastBuyAt)) / 1000);
    return { action: 'skip', reason: `cooldown (${left} s)` };
  }
  if (snapshot.liquidityUsd < effectiveCfg.minLiquidityUsd) return { action: 'skip', reason: `płynność ${Math.round(snapshot.liquidityUsd)} USD poniżej minimum ${effectiveCfg.minLiquidityUsd} USD` };
  if (flow.signal !== 'buy') return { action: 'skip', reason: flowWaitReason(flow, effectiveCfg) };

  // Zawsze pomijamy anty-pattern
  // (funkcja antiPatternSkip zwraca false)

  const rng = ctx.rng ?? Math.random;
  let usd: number;
  if (effectiveCfg.tradeSizing === 'fixed') {
    usd = effectiveCfg.fixedTradeUsd;
  } else {
    const top = Math.min(effectiveCfg.maxTradeUsd * 1.5, Math.max(effectiveCfg.minTradeUsd, flow.avgTriggerUsd * 2));
    usd = round(effectiveCfg.minTradeUsd + rng() * (top - effectiveCfg.minTradeUsd), 2);
  }

  const volatility = analysis && !analysis.insufficientData ? analysis.metrics.volatilityPct : 15;
  usd = adaptivePositionSize(usd, volatility, snapshot.liquidityUsd, effectiveCfg);

  // Pump agresywny – 5% szansy, mnożnik do 8x
  if (rng() < 0.05) {
    const pumpMult = 2 + rng() * 6; // 2x do 8x
    usd = Math.min(usd * pumpMult, effectiveCfg.maxTradeUsd * 3);
  }

  if (ctx.portfolioIndex !== undefined && ctx.totalPortfolios && ctx.totalPortfolios > 1) {
    return { action: 'buy', usd, reason: `strategy:entry:aggressive:stagger_${ctx.portfolioIndex}` };
  }

  const n = flow.trigger === 'streak' && flow.streak ? flow.streak.count : flow.sells;
  return { action: 'buy', usd, reason: `strategy:entry:aggressive:${n}_sells` };
}
```

- **Sekcja panelu z ostatniego commita (HEAD) — `web/src/pages/Strategy.tsx`** (web/src/pages/Strategy.tsx @ HEAD, linie 75–184)

```ts
/** Progi adaptacyjne silnika: globalne (nie per taktyka) — edytują bezpośrednio „trading”, działają niezależnie od aktywnej taktyki. */
const ADAPTIVE_MASTER = {
  key: 'useAdaptiveStrategy',
  label: 'Włącz adaptacyjną strategię',
  type: 'toggle',
  def: false,
  help: 'Bot sam dopasowuje progi taktyki Kontra do zmienności, trendu i płynności rynku. Gdy wyłączone, wszystkie poniższe ustawienia są ignorowane.',
} as const;

const ADAPTIVE_GROUPS: FieldGroup[] = [
  {
    tab: 'Zmienność',
    title: 'Progi zmienności',
    desc: 'Na tej podstawie bot uznaje rynek za spokojny, normalny albo bardzo zmienny.',
    fields: [
      { key: 'adaptiveVolatilityHigh', label: 'Wysoka zmienność od', type: 'number', unit: '%', step: 0.5, min: 0, def: 15 },
      { key: 'adaptiveVolatilityLow', label: 'Niska zmienność do', type: 'number', unit: '%', step: 0.5, min: 0, def: 4 },
    ],
  },
  {
    tab: 'Zmienność',
    title: 'Przy wysokiej zmienności',
    desc: 'Rynek mocno się rusza — bot reaguje szybciej i chętniej.',
    fields: [
      { key: 'adaptiveFlowTriggerDecrementHighVol', label: 'Reakcja po mniejszej liczbie transakcji', type: 'number', step: 1, min: 0, def: 1, help: 'O tyle mniej transakcji z rzędu (min. 2)' },
      { key: 'adaptiveFlowDominanceMultiplierHighVol', label: 'Mnożnik przewagi strony', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.8, help: 'Poniżej 1 = łagodniejszy próg przewagi' },
      { key: 'adaptiveCooldownMultiplierHighVol', label: 'Mnożnik odstępu między zakupami', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.8, help: 'Poniżej 1 = częstsze zakupy' },
    ],
  },
  {
    tab: 'Zmienność',
    title: 'Przy niskiej zmienności',
    desc: 'Rynek stoi — bot jest ostrożniejszy i czeka na mocniejszy sygnał.',
    fields: [
      { key: 'adaptiveFlowTriggerIncrementLowVol', label: 'Reakcja po większej liczbie transakcji', type: 'number', step: 1, min: 0, def: 2, help: 'O tyle więcej transakcji z rzędu (maks. 10)' },
      { key: 'adaptiveFlowDominanceMultiplierLowVol', label: 'Mnożnik przewagi strony', type: 'number', unit: '×', step: 0.05, min: 0, def: 1.4, help: 'Powyżej 1 = ostrzejszy próg przewagi' },
      { key: 'adaptiveCooldownMultiplierLowVol', label: 'Mnożnik odstępu między zakupami', type: 'number', unit: '×', step: 0.05, min: 0, def: 1.3, help: 'Powyżej 1 = rzadsze zakupy' },
    ],
  },
  {
    tab: 'Trend i wolumen',
    title: 'Trend',
    fields: [
      { key: 'adaptiveCooldownMultiplierStrongBullish', label: 'Odstęp przy silnym wzroście', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.7, help: 'Mnożnik odstępu między zakupami' },
      { key: 'adaptiveFlowTriggerIncrementBearish', label: 'Reakcja przy trendzie spadkowym', type: 'number', step: 1, min: 0, def: 1, help: 'O tyle więcej transakcji z rzędu' },
    ],
  },
  {
    tab: 'Trend i wolumen',
    title: 'Skok wolumenu',
    desc: 'Gdy wolumen jest ponad 5× wyższy niż wcześniej, bot może kupować większymi kwotami.',
    fields: [
      { key: 'adaptiveMaxTradeUsdMultiplierHighVolRatio', label: 'Mnożnik maks. kwoty zakupu', type: 'number', unit: '×', step: 0.05, min: 0, def: 1.5 },
      { key: 'adaptiveMinTradeUsdMultiplierHighVolRatio', label: 'Mnożnik min. kwoty zakupu', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.9 },
    ],
  },
  {
    tab: 'Płynność i cisza',
    title: 'Niska płynność',
    desc: 'Gdy płynność jest mniejsza niż 1,5× minimum z Ustawień.',
    fields: [
      { key: 'adaptiveLiquidityMaxPositionRatio', label: 'Maks. zakup jako część płynności', type: 'number', step: 0.005, min: 0, max: 1, def: 0.02, help: '0,02 = najwyżej 2% płynności puli' },
    ],
  },
  {
    tab: 'Płynność i cisza',
    title: 'Mały ruch na rynku',
    desc: 'Gdy w oknie jest za mało transakcji, bot obniża progi i skraca odstęp o połowę.',
    fields: [
      { key: 'adaptiveIdleThresholdSeconds', label: 'Okno sprawdzania ruchu', type: 'number', unit: 's', step: 10, min: 0, def: 300 },
      { key: 'adaptiveIdleMinTrades', label: 'Mały ruch, gdy mniej niż', type: 'number', unit: 'transakcji', step: 1, min: 0, def: 3 },
    ],
  },
  {
    tab: 'Anty-detekcja',
    title: 'Losowe pomijanie zakupów',
    desc: 'Bot czasem odpuszcza sygnał, żeby jego zakupy nie układały się w łatwy do wykrycia wzór.',
    fields: [
      { key: 'antiPatternWindow', label: 'Analizuj ostatnie', type: 'number', unit: 'decyzji', step: 1, min: 0, def: 10 },
      { key: 'antiPatternAllBuysSkipProb', label: 'Szansa pominięcia: same zakupy', type: 'number', step: 0.05, min: 0, max: 1, def: 0.3, help: '0,3 = 30%' },
      { key: 'antiPatternRegularIntervalSkipProb', label: 'Szansa pominięcia: równe odstępy', type: 'number', step: 0.05, min: 0, max: 1, def: 0.6, help: '0,6 = 60%' },
      { key: 'antiPatternCvThreshold', label: 'Odstępy „równe”, gdy CV poniżej', type: 'number', step: 0.01, min: 0, def: 0.15, help: 'Im niżej, tym rzadziej uznaje odstępy za regularne' },
    ],
  },
  {
    tab: 'Wielkość pozycji',
    title: 'Kwota zakupu a zmienność',
    desc: 'Kwota zakupu jest mnożona zależnie od zmienności, ale zawsze mieści się w min./maks. kwocie z Ustawień.',
    fields: [
      { key: 'positionSizeVolatilityHigh', label: 'Wysoka zmienność od', type: 'number', unit: '%', step: 0.5, min: 0, def: 20 },
      { key: 'positionSizeMultiplierHighVol', label: 'Mnożnik przy wysokiej', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.7 },
      { key: 'positionSizeVolatilityLow', label: 'Niska zmienność do', type: 'number', unit: '%', step: 0.5, min: 0, def: 5 },
      { key: 'positionSizeMultiplierLowVol', label: 'Mnożnik przy niskiej', type: 'number', unit: '×', step: 0.05, min: 0, def: 1.2 },
    ],
  },
  {
    tab: 'Inne',
    title: 'Rozłożenie zakupów między portfele',
    fields: [
      { key: 'staggerDelayMultiplier', label: 'Losowość opóźnienia', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.5, help: '0 = portfele kupują w równych odstępach' },
    ],
  },
  {
    tab: 'Inne',
    title: 'Backtest',
    fields: [
      { key: 'backtestCapitalFraction', label: 'Kapitał na jedną transakcję', type: 'number', step: 0.01, min: 0, max: 1, def: 0.1, help: '0,1 = 10% kapitału' },
    ],
  },
];
```

- **Wyświetlenie sekcji w panelu (HEAD) — `web/src/pages/Strategy.tsx`** (web/src/pages/Strategy.tsx @ HEAD, linie 308–308)

```ts
      <SettingsForm section="trading" title="Strategia adaptacyjna" groups={ADAPTIVE_GROUPS} master={ADAPTIVE_MASTER} tabbed />
```
