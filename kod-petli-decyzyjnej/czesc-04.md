# SolDesk — kod pętli decyzyjnej, część 4/5

## 4. Odniesienia do `useAdaptiveStrategy`, `adaptive*`, `antiPattern*` (ciąg dalszy)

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
