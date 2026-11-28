import type { FlowTrade, MarketAnalysis, MarketSnapshot, Position, TradingConfig } from '../../../shared/types.ts';
import { round } from '../core/util.ts';

export type EntryDecision = { action: 'buy'; usd: number; reason: string } | { action: 'skip'; reason: string };

/**
 * Strategia wejścia: kupno tylko w dozwolonym scenariuszu, z wystarczającą pewnością,
 * płynnością, po upływie cooldownu i w limicie liczby pozycji. Kwota losowa lub stała.
 */
export function evaluateEntry(ctx: {
  analysis: MarketAnalysis | null;
  snapshot: MarketSnapshot | null;
  openPositions: Position[];
  lastBuyAt: number | null;
  now: number;
  cfg: TradingConfig;
  rng?: () => number;
}): EntryDecision {
  const { analysis, snapshot, cfg, now } = ctx;
  if (!analysis || !snapshot) return { action: 'skip', reason: 'brak danych rynkowych' };
  if (analysis.insufficientData) return { action: 'skip', reason: analysis.reasons[0] ?? 'za mało danych' };
  if (ctx.openPositions.length >= cfg.maxOpenPositions) return { action: 'skip', reason: 'limit otwartych pozycji' };
  if (ctx.lastBuyAt && now - ctx.lastBuyAt < cfg.buyCooldownSeconds * 1000) {
    const left = Math.ceil((cfg.buyCooldownSeconds * 1000 - (now - ctx.lastBuyAt)) / 1000);
    return { action: 'skip', reason: `cooldown (${left} s)` };
  }
  if (snapshot.liquidityUsd < cfg.minLiquidityUsd) return { action: 'skip', reason: `płynność ${Math.round(snapshot.liquidityUsd)} USD poniżej minimum ${cfg.minLiquidityUsd} USD` };
  if (!cfg.entryScenarios.includes(analysis.scenario)) {
    return { action: 'skip', reason: `scenariusz ${analysis.scenario} poza listą wejść` };
  }
  if (analysis.confidence < cfg.minConfidence) return { action: 'skip', reason: 'zbyt niska pewność klasyfikacji' };
  if (cfg.minVolumeRatio > 0 && analysis.metrics.volumeRatio < cfg.minVolumeRatio) {
    return { action: 'skip', reason: `wolumen ×${analysis.metrics.volumeRatio.toFixed(2)} poniżej progu ×${cfg.minVolumeRatio}` };
  }
  if (cfg.minBuySellRatio > 0) {
    const ratio = snapshot.buys5m / Math.max(1, snapshot.sells5m);
    if (snapshot.buys5m === 0 || ratio < cfg.minBuySellRatio) {
      return { action: 'skip', reason: `kupna/sprzedaże ${snapshot.buys5m}/${snapshot.sells5m} poniżej progu ×${cfg.minBuySellRatio}` };
    }
  }
  const rng = ctx.rng ?? Math.random;
  const usd = cfg.tradeSizing === 'fixed' ? cfg.fixedTradeUsd : round(cfg.minTradeUsd + rng() * (cfg.maxTradeUsd - cfg.minTradeUsd), 2);
  return { action: 'buy', usd: Math.min(cfg.maxTradeUsd, Math.max(cfg.minTradeUsd, usd)), reason: `strategy:entry:${analysis.scenario}` };
}

/** Losowy odstęp między zakupami z zakresu [buyCooldownSeconds, buyCooldownMaxSeconds]; gdy maks. ≤ min, odstęp jest stały. */
export function pickCooldownSeconds(cfg: TradingConfig, rng: () => number = Math.random): number {
  const { buyCooldownSeconds: min, buyCooldownMaxSeconds: max } = cfg;
  if (max <= min) return min;
  return Math.round(min + rng() * (max - min));
}

/** Kontra: losowa przewaga strony z zakresu [flowDominance, flowDominanceMax]; gdy maks. ≤ min, przewaga jest stała. */
export function pickFlowDominance(cfg: TradingConfig, rng: () => number = Math.random): number {
  const { flowDominance: min, flowDominanceMax: max } = cfg;
  if (max <= min) return min;
  return round(min + rng() * (max - min), 2);
}

/** Wynik pozycji względem kosztu (z opłatami) przy danej cenie rynkowej. */
export function positionPnlPct(position: Position, priceSol: number): number {
  if (position.costSol <= 0) return 0;
  return ((position.amount * priceSol) / position.costSol - 1) * 100;
}

/** Deterministyczny rozrzut [0,1) z id pozycji i „soli” — różne zastosowania (czas, TP, SL…) dostają niezależne wartości. */
function jitterUnit(positionId: number, salt: number): number {
  const h = Math.sin(positionId * 12.9898 + salt * 78.233) * 43758.5453;
  return h - Math.floor(h);
}

/**
 * Rozrzut maks. czasu trzymania per pozycja (deterministyczny z id pozycji, ±75%) — żeby pozycje otwarte
 * prawie naraz (wiele portfeli w jednym wachlarzu) nie wygasały co do sekundy razem, tylko rozłożone w czasie.
 */
function maxHoldJitter(positionId: number): number {
  return 0.25 + jitterUnit(positionId, 0) * 1.5;
}

/**
 * Rozrzut progu take-profit/stop-loss/trailing per pozycja (±20%) — pozycje kupione blisko siebie w czasie
 * i po podobnej cenie mają prawie identyczne poziomy wyjścia; bez rozrzutu wszystkie przebijałyby próg
 * przy tym samym ruchu ceny i sprzedawały się naraz. `salt` rozdziela TP/SL/trailing na niezależne wartości.
 */
function exitLevelJitter(positionId: number, salt: number): number {
  return 0.8 + jitterUnit(positionId, salt) * 0.4;
}

/**
 * Strategia wyjścia. Twardy stop-loss działa zawsze; pozostałe reguły dopiero
 * po minimalnym czasie utrzymywania pozycji.
 */
export function evaluateExit(ctx: { position: Position; priceSol: number; analysis: MarketAnalysis | null; now: number; cfg: TradingConfig }): string | null {
  const { position, priceSol, cfg, analysis } = ctx;
  const pnl = positionPnlPct(position, priceSol);
  const heldSec = (ctx.now - position.openedAt) / 1000;
  if (cfg.hardStopLossPct > 0 && pnl <= -cfg.hardStopLossPct) return 'strategy:exit:hard_stop_loss';
  if (heldSec < cfg.minHoldSeconds) return null;
  if (cfg.takeProfitPct > 0 && pnl >= cfg.takeProfitPct * exitLevelJitter(position.id, 1)) return 'strategy:exit:take_profit';
  if (cfg.stopLossPct > 0 && pnl <= -cfg.stopLossPct * exitLevelJitter(position.id, 2)) return 'strategy:exit:stop_loss';
  if (
    cfg.trailingStopPct > 0 &&
    position.peakPriceSol > position.entryPriceSol &&
    priceSol <= position.peakPriceSol * (1 - (cfg.trailingStopPct * exitLevelJitter(position.id, 3)) / 100)
  ) {
    return 'strategy:exit:trailing_stop';
  }
  if (cfg.maxHoldSeconds > 0 && heldSec >= cfg.maxHoldSeconds * maxHoldJitter(position.id)) return 'strategy:exit:max_hold_time';
  if (analysis && !analysis.insufficientData && cfg.exitOnScenarios.includes(analysis.scenario)) {
    return `strategy:exit:scenario_${analysis.scenario}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Taktyka Kontra: reakcja na bieżące transakcje na rynku (wszystkie, także z portfeli tego panelu)
// ---------------------------------------------------------------------------

export interface FlowRead {
  /** 'buy' = rynek sprzedaje → bot kupuje; 'sell' = rynek kupuje → bot sprzedaje */
  signal: 'buy' | 'sell' | null;
  sells: number;
  buys: number;
  sellUsd: number;
  buyUsd: number;
  /** średnia kwota transakcji, które dały sygnał (USD) */
  avgTriggerUsd: number;
  /** czas najnowszej transakcji branej pod uwagę — po reakcji bota starsze nie liczą się ponownie */
  newestTs: number;
  /** ostatnie transakcje z rzędu po tej samej stronie (od najnowszej wstecz) */
  streak: FlowStreak | null;
  /** co dało sygnał: seria z rzędu, przewaga obrotu w oknie, albo (przy długiej bezczynności) ostatnia transakcja na rynku */
  trigger: 'streak' | 'wave' | 'idle' | null;
}

export interface FlowStreak {
  side: 'buy' | 'sell';
  count: number;
  usd: number;
}

/**
 * Co widać w oknie obserwacji: wszystkie transakcje od flowMinTradeUsd (też z portfeli użytkownika i zlecenia samego bota), młodsze niż flowWindowSeconds
 * i nowsze niż ostatnia reakcja bota (consumedTs). Sygnał, gdy:
 * - seria: ostatnie flowTriggerCount transakcji z rzędu jest po jednej stronie (np. 3 sprzedaże pod rząd → kupno), albo
 * - fala: jedna strona ma w oknie co najmniej flowTriggerCount transakcji i flowDominance razy większy obrót niż druga.
 */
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

/** „1 sprzedaż”, „3 sprzedaże”, „5 sprzedaży” / „1 kupno”, „3 kupna”, „5 kupien”. */
export function tradesWord(n: number, side: 'buy' | 'sell'): string {
  const few = n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14);
  const [one, some, many] = side === 'sell' ? ['sprzedaż', 'sprzedaże', 'sprzedaży'] : ['kupno', 'kupna', 'kupien'];
  return `${n} ${n === 1 ? one : few ? some : many}`;
}

/** Krótki opis tego, co dało sygnał, np. „3 sprzedaże z rzędu (4.20 USD)” albo „fala sprzedaży: 7 × razem 731.45 USD”. */
export function flowTriggerText(flow: FlowRead): string {
  const sell = flow.signal === 'buy';
  if (flow.trigger === 'idle') return `bezczynność — reaguję mimo braku normalnego sygnału (${flow.avgTriggerUsd.toFixed(2)} USD)`;
  if (flow.trigger === 'streak' && flow.streak) return `${tradesWord(flow.streak.count, flow.streak.side)} z rzędu (${flow.streak.usd.toFixed(2)} USD)`;
  return sell ? `fala sprzedaży: ${flow.sells} × razem ${flow.sellUsd.toFixed(2)} USD` : `fala kupna: ${flow.buys} × razem ${flow.buyUsd.toFixed(2)} USD`;
}

/**
 * Bezczynność: ostatnia znana transakcja na rynku (od progu flowMinTradeUsd), niezależnie od okna i liczby z rzędu.
 * Mapowanie jak w readFlow: rynek sprzedał → bot kupuje; rynek kupił → bot sprzedaje.
 */
export function lastTradeSignal(trades: readonly FlowTrade[], cfg: TradingConfig, now: number): { signal: 'buy' | 'sell'; usd: number } | null {
  let latest: FlowTrade | null = null;
  for (const t of trades) {
    if (t.usd < cfg.flowMinTradeUsd || t.ts > now + 5000) continue;
    if (!latest || t.ts > latest.ts) latest = t;
  }
  if (!latest) return null;
  return { signal: latest.side === 'sell' ? 'buy' : 'sell', usd: latest.usd };
}

/** Czytelny opis, na co bot czeka (sygnał w panelu). */
export function flowWaitReason(flow: FlowRead, cfg: TradingConfig): string {
  const now = flow.streak ? `ostatnio ${tradesWord(flow.streak.count, flow.streak.side)} z rzędu` : 'brak nowych transakcji';
  return `czekam na ${tradesWord(cfg.flowTriggerCount, 'sell')} z rzędu (${now}; w ${cfg.flowWindowSeconds} s: ${flow.sells} sprz. / ${flow.buys} kup. ≥${cfg.flowMinTradeUsd} USD)`;
}

/**
 * Wejście Kontry: rynek wyprzedaje → kupno losowej kwoty. Górna granica losowania to mniejsza z wartości:
 * maks. kwota z Ustawień i średnia kwota sprzedaży, która dała sygnał (bot nie kupuje więcej niż „tłum” sprzedał).
 */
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

export interface DynamicLevels {
  takeProfitPct: number;
  stopLossPct: number;
  /** zmienność w horyzoncie trzymania pozycji (%), z której wyliczono poziomy */
  volatilityPct: number;
  /** koszt wyjścia z pozycji (%): prowizja, poślizg i opłata sieci względem wielkości pozycji */
  exitCostPct: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Dynamiczne TP/SL Kontry, liczone przy każdej ocenie:
 * - zmienność z analizy świec (odch. std. na świecę × √liczby świec w typowym czasie trzymania),
 *   a gdy analiza nie ma danych — z rozrzutu cen ostatnich transakcji;
 * - TP co najmniej pokrywa koszt wyjścia + 1,5 pp (żeby zysk nie zniknął w opłatach), SL ≥ 3% i poniżej twardego SL.
 */
// --- tryb cichego rynku -------------------------------------------------------------------------

/** Ruch na rynku: transakcje od zwykłego progu kwoty w oknie trybu cichego. */
export function flowActivity(trades: readonly FlowTrade[], now: number, cfg: TradingConfig): number {
  const from = now - cfg.flowQuietWindowSeconds * 1000;
  let n = 0;
  for (const t of trades) if (t.usd >= cfg.flowMinTradeUsd && t.ts > from && t.ts <= now + 5000) n++;
  return n;
}

/**
 * Czy rynek jest cichy. Z histerezą, żeby tryb nie migał: wejście, gdy ruch spadnie poniżej progu,
 * wyjście dopiero, gdy wzrośnie do 1,5× progu.
 */
export function isQuietMarket(activity: number, cfg: TradingConfig, wasQuiet: boolean): boolean {
  if (!cfg.flowQuietEnabled) return false;
  const exitAt = Math.max(cfg.flowQuietBelowTrades + 1, Math.ceil(cfg.flowQuietBelowTrades * 1.5));
  return wasQuiet ? activity < exitAt : activity < cfg.flowQuietBelowTrades;
}

/**
 * Progi obowiązujące w danym trybie: na cichym rynku niższa kwota, mniej transakcji z rzędu i dłuższe okno.
 * Tryb cichy tylko luzuje — gdy zwykłe progi są już łagodniejsze, zostają.
 */
export function flowConfig(cfg: TradingConfig, quiet: boolean): TradingConfig {
  if (!quiet) return cfg;
  return {
    ...cfg,
    flowMinTradeUsd: Math.min(cfg.flowMinTradeUsd, cfg.flowQuietMinTradeUsd),
    flowTriggerCount: Math.min(cfg.flowTriggerCount, cfg.flowQuietTriggerCount),
    flowWindowSeconds: Math.max(cfg.flowWindowSeconds, cfg.flowQuietWindowSeconds),
  };
}

export function dynamicLevels(ctx: {
  analysis: MarketAnalysis | null;
  trades: readonly FlowTrade[];
  now: number;
  cfg: TradingConfig;
  timeframeSec: number;
  /** koszt pozycji w walucie natywnej (do udziału opłaty sieci w koszcie wyjścia) */
  costSol: number;
  /** cichy rynek: ciaśniejszy TP (mniejszy zysk, ale realny przy małym popycie) */
  quiet?: boolean;
}): DynamicLevels {
  const { cfg, analysis } = ctx;
  const holdSec = cfg.maxHoldSeconds > 0 ? cfg.maxHoldSeconds / 3 : 300;
  let vol: number | null = null;
  if (analysis && !analysis.insufficientData && analysis.metrics.volatilityPct > 0) {
    vol = analysis.metrics.volatilityPct * Math.sqrt(Math.max(1, holdSec / Math.max(1, ctx.timeframeSec)));
  } else {
    const prices = ctx.trades.filter((t) => t.priceUsd > 0 && t.ts >= ctx.now - 300_000).map((t) => t.priceUsd);
    if (prices.length >= 5) vol = (Math.max(...prices) / Math.min(...prices) - 1) * 100 * 0.5;
  }
  const volatilityPct = round(vol ?? 6, 2);
  const networkSol = cfg.paperNetworkFeeSol + cfg.priorityFeeLamports / 1e9;
  const exitCostPct = cfg.paperPlatformFeePct + cfg.paperSlippagePct + (ctx.costSol > 0 ? (networkSol / ctx.costSol) * 100 : 0);
  const slCap = cfg.hardStopLossPct > 0 ? Math.max(3, Math.min(20, cfg.hardStopLossPct - 1)) : 20;
  // na cichym rynku mało kto kupi drożej — TP bliżej (1× zmienności, maks. 12%), ale dalej ponad kosztami wyjścia
  const tpK = ctx.quiet ? 1 : 1.6;
  const tpCap = ctx.quiet ? 12 : 30;
  return {
    takeProfitPct: round(clamp(Math.max(exitCostPct + 1.5, tpK * volatilityPct), 3, Math.max(tpCap, exitCostPct + 1.5)), 1),
    stopLossPct: round(clamp(1.2 * volatilityPct, 3, slCap), 1),
    volatilityPct,
    exitCostPct: round(exitCostPct, 2),
  };
}

/** Wyjście Kontry dla jednej pozycji: twardy SL zawsze, potem (po min. czasie) dynamiczne TP/SL i maks. czas trzymania. */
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

/**
 * Fala kupna na rynku → bot sprzedaje jedną pozycję: tę z największym zyskiem, o ile po kosztach wyjścia
 * jest na plusie i minął min. czas trzymania. Pozycji na minusie nie sprzedaje (od tego jest SL).
 */
export function pickFlowExit(ctx: { positions: Position[]; priceSol: number; now: number; cfg: TradingConfig; levelsFor: (p: Position) => DynamicLevels }): Position | null {
  let best: { p: Position; pnl: number } | null = null;
  for (const p of ctx.positions) {
    if ((ctx.now - p.openedAt) / 1000 < ctx.cfg.minHoldSeconds) continue;
    const pnl = positionPnlPct(p, ctx.priceSol);
    if (pnl < ctx.levelsFor(p).exitCostPct + 0.5) continue;
    if (!best || pnl > best.pnl) best = { p, pnl };
  }
  return best?.p ?? null;
}
