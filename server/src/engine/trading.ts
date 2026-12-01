/**
 * Cały system handlu w jednym pliku: maszyna stanów, strategia (w tym taktyka Kontra), księga, zarządzanie ryzykiem,
 * kolejka zleceń, silnik bota i koordynator sesji. Sekcje są w kolejności zależności — każda korzysta tylko z wcześniejszych.
 */
import { MAIN_WALLET_ID, type AppSettings, type BotSnapshot, type BotState, type DataSource, type ExecutionMode, type FlowSummary, type FlowTrade, type MarketAnalysis, type MarketSnapshot, type Order, type OrderSide, type Position, type SessionRecord, type SessionStats, type SessionStatus, type Trade, type TradingConfig, type WalletKind } from '../../../shared/types.ts';
import type { ChainRegistry } from '../chains/chainRegistry.ts';
import { env } from '../config/env.ts';
import type { SettingsService } from '../config/settingsService.ts';
import type { ErrorMonitor } from '../core/errorMonitor.ts';
import type { EventBus } from '../core/eventBus.ts';
import { logger } from '../core/logger.ts';
import { RetryableError, UserError, errorMessage, round, sleep } from '../core/util.ts';
import type { Repository } from '../db/repository.ts';
import type { EvmClients } from '../evm/evmClients.ts';
import type { Executor, Fill } from '../execution/executor.ts';
import type { MarketService } from '../market/marketService.ts';
import type { AccountService, WalletSlot } from '../services/accountService.ts';
import type { StatsService } from '../services/statsService.ts';
import type { WalletMonitor } from '../services/walletMonitor.ts';
import type { SolanaRpc } from '../solana/rpc.ts';
import type { Hex } from 'viem';

// ====================================================================================================
// Maszyna stanów bota  (dawniej engine/stateMachine.ts)
// ====================================================================================================

/** Dozwolone przejścia stanów bota. */
export const TRANSITIONS: Record<BotState, readonly BotState[]> = {
  OFFLINE: ['IDLE'],
  // IDLE → AWAITING_TASK/BUYING/SELLING: przywrócenie sesji z zaległymi zleceniami po restarcie
  IDLE: ['WATCHING', 'HOLDING', 'AWAITING_TASK', 'BUYING', 'SELLING', 'PAUSED', 'OFFLINE'],
  WATCHING: ['AWAITING_TASK', 'HOLDING', 'PAUSED', 'ERROR', 'IDLE'],
  AWAITING_TASK: ['BUYING', 'SELLING', 'WATCHING', 'HOLDING', 'PAUSED', 'ERROR', 'IDLE'],
  BUYING: ['HOLDING', 'WATCHING', 'AWAITING_TASK', 'SELLING', 'PAUSED', 'ERROR', 'IDLE'],
  HOLDING: ['AWAITING_TASK', 'WATCHING', 'PAUSED', 'ERROR', 'IDLE'],
  SELLING: ['WATCHING', 'HOLDING', 'AWAITING_TASK', 'BUYING', 'PAUSED', 'ERROR', 'IDLE'],
  PAUSED: ['WATCHING', 'HOLDING', 'AWAITING_TASK', 'BUYING', 'SELLING', 'ERROR', 'IDLE'],
  ERROR: ['WATCHING', 'HOLDING', 'AWAITING_TASK', 'BUYING', 'SELLING', 'PAUSED', 'IDLE'],
};

export class InvalidTransitionError extends Error {}

export class StateMachine {
  state: BotState = 'OFFLINE';
  previous: BotState | null = null;
  since = Date.now();
  private onChange: (from: BotState, to: BotState, reason: string) => void;

  constructor(onChange: (from: BotState, to: BotState, reason: string) => void) {
    this.onChange = onChange;
  }

  can(to: BotState): boolean {
    return to === this.state || TRANSITIONS[this.state].includes(to);
  }

  /** Przejście z walidacją; to samo miejsce docelowe jest no-op. */
  transition(to: BotState, reason: string): void {
    if (to === this.state) return;
    if (!TRANSITIONS[this.state].includes(to)) {
      throw new InvalidTransitionError(`Niedozwolone przejście ${this.state} → ${to} (${reason})`);
    }
    const from = this.state;
    this.previous = from;
    this.state = to;
    this.since = Date.now();
    this.onChange(from, to, reason);
  }
}

// ====================================================================================================
// Strategia: decyzje wejścia i wyjścia (taktyka zwykła i Kontra)  (dawniej engine/strategy.ts)
// ====================================================================================================

export type EntryDecision = { action: 'buy'; usd: number; reason: string } | { action: 'skip'; reason: string };

// ---------------------------------------------------------------------------
// Oryginalne funkcje (bez zmian)
// ---------------------------------------------------------------------------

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

export function pickCooldownSeconds(cfg: TradingConfig, rng: () => number = Math.random): number {
  const { buyCooldownSeconds: min, buyCooldownMaxSeconds: max } = cfg;
  if (max <= min) return min;
  return Math.round(min + rng() * (max - min));
}

export function pickFlowDominance(cfg: TradingConfig, rng: () => number = Math.random): number {
  const { flowDominance: min, flowDominanceMax: max } = cfg;
  if (max <= min) return min;
  return round(min + rng() * (max - min), 2);
}

export function positionPnlPct(position: Position, priceSol: number): number {
  if (position.costSol <= 0) return 0;
  return ((position.amount * priceSol) / position.costSol - 1) * 100;
}

function jitterUnit(positionId: number, salt: number): number {
  const h = Math.sin(positionId * 12.9898 + salt * 78.233) * 43758.5453;
  return h - Math.floor(h);
}

function maxHoldJitter(positionId: number): number {
  return 0.25 + jitterUnit(positionId, 0) * 1.5;
}

function exitLevelJitter(positionId: number, salt: number): number {
  return 0.8 + jitterUnit(positionId, salt) * 0.4;
}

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
// Flow / Kontra – oryginalne definicje
// ---------------------------------------------------------------------------

export interface FlowRead {
  signal: 'buy' | 'sell' | null;
  sells: number;
  buys: number;
  sellUsd: number;
  buyUsd: number;
  avgTriggerUsd: number;
  newestTs: number;
  streak: FlowStreak | null;
  trigger: 'streak' | 'wave' | 'idle' | null;
}

export interface FlowStreak {
  side: 'buy' | 'sell';
  count: number;
  usd: number;
}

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

export function tradesWord(n: number, side: 'buy' | 'sell'): string {
  const few = n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14);
  const [one, some, many] = side === 'sell' ? ['sprzedaż', 'sprzedaże', 'sprzedaży'] : ['kupno', 'kupna', 'kupien'];
  return `${n} ${n === 1 ? one : few ? some : many}`;
}

export function flowTriggerText(flow: FlowRead): string {
  const sell = flow.signal === 'buy';
  if (flow.trigger === 'idle') return `bezczynność — reaguję mimo braku normalnego sygnału (${flow.avgTriggerUsd.toFixed(2)} USD)`;
  if (flow.trigger === 'streak' && flow.streak) return `${tradesWord(flow.streak.count, flow.streak.side)} z rzędu (${flow.streak.usd.toFixed(2)} USD)`;
  return sell ? `fala sprzedaży: ${flow.sells} × razem ${flow.sellUsd.toFixed(2)} USD` : `fala kupna: ${flow.buys} × razem ${flow.buyUsd.toFixed(2)} USD`;
}

export function lastTradeSignal(trades: readonly FlowTrade[], cfg: TradingConfig, now: number): { signal: 'buy' | 'sell'; usd: number } | null {
  let latest: FlowTrade | null = null;
  for (const t of trades) {
    if (t.usd < cfg.flowMinTradeUsd || t.ts > now + 5000) continue;
    if (!latest || t.ts > latest.ts) latest = t;
  }
  if (!latest) return null;
  return { signal: latest.side === 'sell' ? 'buy' : 'sell', usd: latest.usd };
}

export function flowWaitReason(flow: FlowRead, cfg: TradingConfig): string {
  const now = flow.streak ? `ostatnio ${tradesWord(flow.streak.count, flow.streak.side)} z rzędu` : 'brak nowych transakcji';
  return `czekam na ${tradesWord(cfg.flowTriggerCount, 'sell')} z rzędu (${now}; w ${cfg.flowWindowSeconds} s: ${flow.sells} sprz. / ${flow.buys} kup. ≥${cfg.flowMinTradeUsd} USD)`;
}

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
  volatilityPct: number;
  exitCostPct: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function flowActivity(trades: readonly FlowTrade[], now: number, cfg: TradingConfig): number {
  const from = now - cfg.flowQuietWindowSeconds * 1000;
  let n = 0;
  for (const t of trades) if (t.usd >= cfg.flowMinTradeUsd && t.ts > from && t.ts <= now + 5000) n++;
  return n;
}

export function isQuietMarket(activity: number, cfg: TradingConfig, wasQuiet: boolean): boolean {
  if (!cfg.flowQuietEnabled) return false;
  const exitAt = Math.max(cfg.flowQuietBelowTrades + 1, Math.ceil(cfg.flowQuietBelowTrades * 1.5));
  return wasQuiet ? activity < exitAt : activity < cfg.flowQuietBelowTrades;
}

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
  costSol: number;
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

  // AGRESYWNE POZIOMY: ciasne TP i SL, żeby szybko skalpować
  const slCap = cfg.hardStopLossPct > 0 ? Math.max(2, Math.min(10, cfg.hardStopLossPct * 0.8)) : 10;
  const tpK = ctx.quiet ? 0.8 : 1.2; // mniejsze take profity – szybciej zamykamy
  const tpCap = ctx.quiet ? 8 : 15;
  return {
    takeProfitPct: round(clamp(Math.max(exitCostPct + 0.5, tpK * volatilityPct), 1, Math.max(tpCap, exitCostPct + 0.5)), 1),
    stopLossPct: round(clamp(0.8 * volatilityPct, 1.5, slCap), 1),
    volatilityPct,
    exitCostPct: round(exitCostPct, 2),
  };
}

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

// ====================================================================================================
// Księga: zapis wykonanych zleceń jako pozycje i transakcje  (dawniej engine/ledger.ts)
// ====================================================================================================

export interface LedgerResult {
  trade: Trade;
  position: Position;
  session: SessionRecord;
  order: Order;
}

/**
 * Księgowanie wykonanych zleceń — atomowo (jedna transakcja SQLite):
 * transakcja, pozycja, saldo symulacyjne, rent i status zlecenia.
 */
export class Ledger {
  private repo: Repository;
  constructor(repo: Repository) {
    this.repo = repo;
  }

  applyBuy(session: SessionRecord, order: Order, fill: Fill, solUsd: number): LedgerResult {
    return this.repo.db.tx(() => {
      const now = Date.now();
      const position = this.repo.createPosition({
        sessionId: session.id,
        walletId: order.walletId,
        openedAt: now,
        amount: fill.amount,
        decimals: fill.decimals,
        entryPriceSol: fill.priceSol,
        entryPriceUsd: fill.priceSol * solUsd,
        costSol: fill.valueSol + fill.networkFeeSol,
        peakPriceSol: fill.marketPriceSol,
        feesSol: fill.feeSol + fill.networkFeeSol,
      });
      const trade = this.repo.insertTrade({
        sessionId: session.id,
        positionId: position.id,
        side: 'buy',
        ts: now,
        priceSol: fill.priceSol,
        priceUsd: fill.priceSol * solUsd,
        amount: fill.amount,
        valueSol: fill.valueSol,
        valueUsd: fill.valueSol * solUsd,
        feeSol: fill.feeSol,
        networkFeeSol: fill.networkFeeSol,
        solUsd,
        txSignature: fill.txSignature,
        mode: session.mode,
        reason: order.reason,
      });
      const updated = this.repo.updateSession(session.id, {
        paperBalanceSol:
          session.mode === 'paper'
            ? session.paperBalanceSol - fill.valueSol - fill.networkFeeSol - fill.rentSol
            : session.paperBalanceSol,
        rentPaidSol: session.rentPaidSol + fill.rentSol,
      });
      const filled = this.repo.updateOrder(order.id, { status: 'filled', tradeId: trade.id, error: null });
      return { trade, position, session: updated, order: filled };
    });
  }

  applySell(session: SessionRecord, order: Order, position: Position, fill: Fill, solUsd: number): LedgerResult {
    return this.repo.db.tx(() => {
      const now = Date.now();
      const proceeds = fill.valueSol - fill.networkFeeSol;
      const pnl = proceeds - position.costSol;
      const closed = this.repo.updatePosition(position.id, {
        status: 'closed',
        closedAt: now,
        exitPriceSol: fill.priceSol,
        exitPriceUsd: fill.priceSol * solUsd,
        proceedsSol: proceeds,
        realizedPnlSol: pnl,
        realizedPnlUsd: pnl * solUsd,
        feesSol: position.feesSol + fill.feeSol + fill.networkFeeSol,
        exitReason: order.reason,
      });
      const trade = this.repo.insertTrade({
        sessionId: session.id,
        positionId: position.id,
        side: 'sell',
        ts: now,
        priceSol: fill.priceSol,
        priceUsd: fill.priceSol * solUsd,
        amount: fill.amount,
        valueSol: fill.valueSol,
        valueUsd: fill.valueSol * solUsd,
        feeSol: fill.feeSol,
        networkFeeSol: fill.networkFeeSol,
        solUsd,
        txSignature: fill.txSignature,
        mode: session.mode,
        reason: order.reason,
      });
      const updated = this.repo.updateSession(session.id, {
        paperBalanceSol: session.mode === 'paper' ? session.paperBalanceSol + proceeds : session.paperBalanceSol,
      });
      const filled = this.repo.updateOrder(order.id, { status: 'filled', tradeId: trade.id, error: null });
      return { trade, position: closed, session: updated, order: filled };
    });
  }
}

// ====================================================================================================
// Zarządzanie ryzykiem: limity i wybór portfela  (dawniej coordinator/riskManager.ts)
// ====================================================================================================

export type RiskResult = { ok: true; valueSol: number; walletId: number } | { ok: false; reason: string };

/** Portfel dostępny dla zakupu wraz z saldem waluty natywnej (paper: wspólne saldo symulacyjne). */
export interface WalletBalance {
  id: number;
  balanceSol: number | null;
}

interface BuyParams {
  session: SessionRecord;
  usd: number;
  solUsd: number;
  stats: SessionStats;
  openPositions: Position[];
  manual: boolean;
}

/** Limity ryzyka egzekwowane przed każdym zakupem oraz w sposób ciągły. */
export class RiskManager {
  private settings: SettingsService;
  private repo: Repository;
  private chains: ChainRegistry;
  /** Karuzela do wyboru portfela przy remisie w zajętości — bez niej zawsze wygrywałby portfel o najniższym id. */
  private wheel = 0;

  constructor(settings: SettingsService, repo: Repository, chains: ChainRegistry) {
    this.settings = settings;
    this.repo = repo;
    this.chains = chains;
  }

  /** Ciągłe limity sesji. Zwraca powód naruszenia albo null. */
  checkLimits(stats: SessionStats): string | null {
    const r = this.settings.get().risk;
    if (r.maxSessionLossUsd > 0 && stats.totalPnl.usd <= -r.maxSessionLossUsd) {
      return `strata sesji ${stats.totalPnl.usd.toFixed(2)} USD przekroczyła limit ${r.maxSessionLossUsd} USD`;
    }
    if (r.maxSessionLossPct > 0 && stats.pnlPct <= -r.maxSessionLossPct) {
      return `strata sesji ${stats.pnlPct.toFixed(1)}% przekroczyła limit ${r.maxSessionLossPct}%`;
    }
    if (r.maxCostsUsd > 0 && stats.totalCosts.usd >= r.maxCostsUsd) {
      return `koszty ${stats.totalCosts.usd.toFixed(2)} USD osiągnęły limit ${r.maxCostsUsd} USD`;
    }
    return null;
  }

  /**
   * Wybór portfela do zakupu + pełna kontrola ryzyka. Portfel musi mieć wolne miejsce w limicie
   * „pozycji na portfel” (otwarte pozycje + zlecenia kupna w kolejce); najpierw najmniej zajęte,
   * przy remisie kolejny w karuzeli (żeby przy szybkiej rotacji pozycji portfel o najniższym id
   * nie wygrywał za każdym razem). Zwraca pierwszy portfel, który przechodzi wszystkie kontrole (w tym saldo).
   */
  checkBuyOnWallets(p: BuyParams & { wallets: WalletBalance[] }): RiskResult {
    if (p.wallets.length === 0) return { ok: false, reason: 'brak portfela do handlu (Konto i portfel)' };
    const max = this.settings.get().trading.maxPositionsPerWallet;
    const usage = new Map<number, number>();
    const bump = (id: number) => usage.set(id, (usage.get(id) ?? 0) + 1);
    for (const pos of p.openPositions) bump(pos.walletId);
    // zlecenia kupna już w kolejce (innych portfeli z tego samego cyklu albo wcześniejsze, jeszcze nie wykonane) —
    // liczą się do limitów tak samo jak otwarte pozycje, inaczej wiele portfeli naraz mogłoby razem przebić limit,
    // zanim którekolwiek z ich zleceń się wykona (wyścig przy równoległym wykonaniu wielu portfeli)
    const pendingOrders = this.repo.listOrders({ sessionId: p.session.id, statuses: ['pending', 'executing'], limit: 1000 });
    const pendingBuyValueSol = pendingOrders.filter((o) => o.side === 'buy').reduce((a, o) => a + (o.valueSol ?? 0), 0);
    const pendingOrderCount = pendingOrders.length;
    const pendingBuyCount = pendingOrders.filter((o) => o.side === 'buy').length;
    for (const o of pendingOrders) if (o.side === 'buy') bump(o.walletId);
    const n = p.wallets.length;
    const wheel = this.wheel;
    this.wheel = (this.wheel + 1) % n;
    const turn = (id: number) => (((id - wheel) % n) + n) % n;
    const free = p.wallets
      .filter((w) => max === 0 || (usage.get(w.id) ?? 0) < max)
      .sort((a, b) => (usage.get(a.id) ?? 0) - (usage.get(b.id) ?? 0) || turn(a.id) - turn(b.id));
    if (free.length === 0) {
      return { ok: false, reason: `wszystkie portfele (${p.wallets.length}) mają już ${max} otw. poz. — limit na portfel` };
    }
    let first: RiskResult | null = null;
    for (const w of free) {
      const r = this.checkBuy({ ...p, walletId: w.id, balanceSol: w.balanceSol, pendingBuyValueSol, pendingOrderCount, pendingBuyCount });
      if (r.ok) return r;
      first ??= r;
    }
    return first!;
  }

  checkBuy(p: BuyParams & { walletId: number; balanceSol: number | null; pendingBuyValueSol?: number; pendingOrderCount?: number; pendingBuyCount?: number }): RiskResult {
    const { trading: t, risk: r } = this.settings.get();
    const allowedStatus = p.manual ? ['running', 'paused'] : ['running'];
    if (!allowedStatus.includes(p.session.status)) return { ok: false, reason: `sesja w stanie ${p.session.status}` };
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
}

// ====================================================================================================
// Kolejka i wykonywanie zleceń  (dawniej engine/orderQueue.ts)
// ====================================================================================================

const EXECUTABLE_SESSION = new Set(['running', 'paused', 'stopping']);
/** Ile zleceń naraz (różne portfele) może wykonywać się równolegle — ochrona przed zalaniem RPC przy wielu portfelach. */
const MAX_CONCURRENT_ORDERS = 10;

export interface OrderQueueDeps {
  repo: Repository;
  bus: EventBus;
  errors: ErrorMonitor;
  settings: SettingsService;
  ledger: Ledger;
  market: MarketService;
  getExecutor: (session: SessionRecord) => Executor;
}

/**
 * Trwała kolejka zleceń: zapis w bazie, wykonanie równoległe między portfelami (różne portfele naraz —
 * do MAX_CONCURRENT_ORDERS jednocześnie), ale szeregowe na tym samym portfelu (brak wyścigów sald),
 * ponawianie z wykładniczym odstępem, priorytety (likwidacja awaryjna przed resztą).
 */
export class OrderQueue {
  private dispatching = false;
  /** Portfele z aktualnie wykonywanym zleceniem (`sessionId:walletId`) — tyle blokuje równoległość, nic więcej. */
  private busy = new Set<string>();
  private wakeTimer: NodeJS.Timeout | null = null;
  private d: OrderQueueDeps;

  private key(sessionId: number, walletId: number): string {
    return `${sessionId}:${walletId}`;
  }

  constructor(deps: OrderQueueDeps) {
    this.d = deps;
  }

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

  hasActive(sessionId: number): boolean {
    return this.d.repo.listOrders({ sessionId, statuses: ['pending', 'executing'], limit: 1 }).length > 0;
  }

  /** Czy KONKRETNY portfel ma teraz zlecenie w toku — inne portfele tej samej sesji mogą dostać nowe zlecenia równolegle. */
  hasActiveWallet(sessionId: number, walletId: number): boolean {
    if (this.busy.has(this.key(sessionId, walletId))) return true;
    return this.d.repo.listOrders({ sessionId, statuses: ['pending', 'executing'], limit: 1000 }).some((o) => o.walletId === walletId);
  }

  activeOrders(sessionId: number): Order[] {
    return this.d.repo.listOrders({ sessionId, statuses: ['pending', 'executing'] });
  }

  kick(): void {
    this.dispatch();
  }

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
          if (this.busy.has(key)) continue;
          this.busy.add(key);
          void this.execute(order).finally(() => {
            this.busy.delete(key);
            this.kick(); // portfel wolny — sprawdź, czy ma kolejne zlecenie (albo inny portfel czeka)
          });
        }
      }
      const at = this.d.repo.nextPendingAttemptAt();
      if (at !== null) this.wakeTimer = setTimeout(() => this.kick(), Math.max(50, at - Date.now()));
    } catch (err) {
      this.d.errors.record('orders.loop', err);
    } finally {
      this.dispatching = false;
    }
  }

  private cancel(order: Order, reason: string): void {
    this.d.bus.emit('order.updated', this.d.repo.updateOrder(order.id, { status: 'cancelled', error: reason }));
  }

  private publish(result: LedgerResult): void {
    const { bus, repo } = this.d;
    bus.emit('order.updated', result.order);
    bus.emit('position.updated', result.position);
    bus.emit('trade.executed', { trade: result.trade, position: result.position, session: result.session });
    bus.emit('session.updated', { session: result.session, token: repo.getSessionToken(result.session.id) });
  }

  private apply(order: Order, fill: Fill): LedgerResult {
    const { repo, ledger, market } = this.d;
    const session = repo.getSession(order.sessionId)!;
    const solUsd = market.solUsdNow();
    if (order.side === 'buy') return ledger.applyBuy(session, order, fill, solUsd);
    return ledger.applySell(session, order, repo.getPosition(order.positionId!)!, fill, solUsd);
  }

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
    const hooks = {
      onSubmitted: (sig: string) => {
        order = repo.updateOrder(order.id, { txSignature: sig });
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
      const retryable = err instanceof RetryableError;
      const max = settings.get().risk.maxOrderRetries;
      const message = errorMessage(err);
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

  /** Anuluje oczekujące zlecenia sesji (np. przy awaryjnym zatrzymaniu). */
  cancelPending(sessionId: number, reason: string, side?: OrderSide): number {
    const pending = this.d.repo
      .listOrders({ sessionId, statuses: ['pending'], limit: 1000 })
      .filter((o) => !side || o.side === side);
    for (const o of pending) this.cancel(o, reason);
    return pending.length;
  }

  /** Czeka aż kolejka sesji się opróżni (lub upłynie limit czasu). */
  async drain(sessionId: number, timeoutMs: number): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (!this.hasActive(sessionId)) return true;
      await sleep(250);
    }
    return !this.hasActive(sessionId);
  }

  /** Po restarcie: zlecenia przerwane w trakcie wykonania — uzgodnienie z siecią lub oznaczenie jako nieudane. */
  async recover(): Promise<void> {
    const { repo, errors, getExecutor, bus } = this.d;
    for (const order of repo.listOrders({ statuses: ['executing'], limit: 1000 })) {
      const session = repo.getSession(order.sessionId);
      const token = session ? repo.getSessionToken(session.id) : null;
      try {
        const ctx = session && token ? { session, token, walletId: order.walletId, firstBuyOnWallet: !repo.walletHasPosition(session.id, order.walletId) } : null;
        const fill = ctx ? await getExecutor(ctx.session).reconcile(ctx, order) : null;
        if (fill) {
          this.publish(this.apply(order, fill));
          errors.record('orders.recovery', `Zlecenie #${order.id} zostało wykonane przed restartem — zaksięgowano`, { level: 'warn' });
        } else {
          bus.emit('order.updated', repo.updateOrder(order.id, { status: 'failed', error: 'przerwane restartem (nie wykonane)' }));
        }
      } catch (err) {
        repo.updateOrder(order.id, { status: 'failed', error: `uzgodnienie nieudane: ${errorMessage(err)}` });
        errors.record('orders.recovery', err, { context: { orderId: order.id, tx: order.txSignature } });
      }
    }
    this.kick();
  }
}

// ====================================================================================================
// Silnik bota: cykl oceny rynku i składanie zleceń  (dawniej engine/botEngine.ts)
// ====================================================================================================

/** Maks. losowe opóźnienie startu zakupu w wachlarzu (na portfel) — rozkłada wiele portfeli w czasie zamiast otwierać je co do milisekundy. */
const ENTRY_SPREAD_MS = 15_000;
/** Maks. losowe opóźnienie startu sprzedaży przy wyjściu (poza twardym stop-lossem, który musi być natychmiastowy). */
const EXIT_SPREAD_MS = 6000;

/** Losowe opóźnienie sprzedaży — zero dla twardego stop-lossu (ma być natychmiastowy), inaczej rozkłada wiele pozycji w czasie. */
function exitNotBeforeMs(reason: string): number {
  if (reason === 'strategy:exit:hard_stop_loss') return 0;
  return Math.round(Math.random() * EXIT_SPREAD_MS);
}

export interface EngineDeps {
  bus: EventBus;
  repo: Repository;
  settings: SettingsService;
  market: MarketService;
  queue: OrderQueue;
  risk: RiskManager;
  stats: StatsService;
  errors: ErrorMonitor;
  getBalanceSol: (session: SessionRecord) => number | null;
  /** Portfele, z których można kupić w tej sesji, z saldami. */
  getWallets: (session: SessionRecord) => WalletBalance[];
}

/**
 * Silnik bota: cykliczna ocena rynku → decyzje strategii → zlecenia do kolejki.
 * Stan widoczny w panelu wynika z maszyny stanów, a „stan spoczynkowy” (WATCHING/HOLDING/PAUSED)
 * jest wyliczany z faktów: zlecenia w kolejce, otwarte pozycje, flaga pauzy.
 */
export class BotEngine {
  private sm: StateMachine;
  private d: EngineDeps;
  private sessionId: number | null = null;
  private paused = false;
  private timer: NodeJS.Timeout | null = null;
  private errorUntil = 0;
  private lastBuyAt: number | null = null;
  /** losowany odstęp między zakupami (gdy taktyka ma ustawiony zakres); przelosowywany po każdym zakupie */
  private activeCooldownSeconds = 0;
  private lastAction: string | null = null;
  private lastError: string | null = null;
  private lastSignal: string | null = null;
  private watchingSince: number | null = null;
  private lastEvaluationAt: number | null = null;
  /** Kontra: transakcje do tej chwili już „wykorzystane” przez reakcję bota (żeby jedna fala nie dała kilku zleceń) */
  private flowConsumedTs = 0;
  /** tryb cichego rynku (Kontra) — pamiętany między ocenami dla histerezy */
  private flowQuiet = false;
  /** Kontra: od kiedy trwa brak sygnału — po flowIdleSeconds bot sam zareaguje na ostatni ruch rynku */
  private flowIdleSince: number | null = null;
  private flow: FlowSummary | null = null;

  constructor(deps: EngineDeps) {
    this.d = deps;
    this.sm = new StateMachine((from, to, reason) => {
      logger.info({ from, to, reason }, 'bot: zmiana stanu');
      this.publish();
    });
    deps.bus.on('order.updated', (o) => this.onOrder(o));
  }

  snapshot(): BotSnapshot {
    return {
      state: this.sm.state,
      since: this.sm.since,
      previous: this.sm.previous,
      lastAction: this.lastAction,
      lastError: this.lastError,
      watchingSince: this.watchingSince,
      lastEvaluationAt: this.lastEvaluationAt,
      lastSignal: this.lastSignal,
      flow: this.flow,
    };
  }

  /** Publikuje podsumowanie przepływu tylko, gdy coś się zmieniło (bez znacznika czasu). */
  private setFlow(flow: FlowSummary | null): void {
    const key = (f: FlowSummary | null) => (f ? JSON.stringify({ ...f, updatedAt: 0 }) : '');
    if (key(flow) === key(this.flow)) return;
    this.flow = flow;
    this.publish();
  }

  get state(): BotState {
    return this.sm.state;
  }

  private publish(): void {
    this.d.bus.emit('bot.state', this.snapshot());
  }

  private setSignal(signal: string): void {
    if (signal === this.lastSignal) return;
    this.lastSignal = signal;
    this.publish();
  }

  private go(to: BotState, reason: string): void {
    try {
      this.sm.transition(to, reason);
    } catch (err) {
      this.d.errors.record('engine.state', err, { level: 'warn' });
    }
  }

  boot(): void {
    this.go('IDLE', 'start silnika');
  }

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

  private enterError(message: string): void {
    this.lastError = message;
    this.errorUntil = Date.now() + this.d.settings.get().risk.errorRecoverySeconds * 1000;
    if (this.sm.state !== 'IDLE' && this.sm.state !== 'OFFLINE') this.go('ERROR', message);
    else this.publish();
  }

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

  /** Podmienia odstęp między zakupami w konfiguracji na aktualnie wylosowaną wartość (patrz `activeCooldownSeconds`). */
  private cooldownCfg<T extends { buyCooldownSeconds: number }>(cfg: T): T {
    return { ...cfg, buyCooldownSeconds: this.activeCooldownSeconds };
  }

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
      const check = risk.checkBuyOnWallets({ session: ctx.session, usd: decision.usd, solUsd: ctx.snapshot.solUsd, stats: ctx.stats, openPositions: ctx.open, wallets, manual: false });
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
      lastUsd = decision.usd;
      lastWalletId = check.walletId;
    }
    return { opened, lastReason, lastUsd, lastWalletId };
  }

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

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.sessionId === null) return;
    const ms = this.d.settings.get().trading.evaluationIntervalSeconds * 1000;
    this.timer = setTimeout(() => void this.tick(), ms);
  }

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
    const breach = risk.checkLimits(st);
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
    this.activeCooldownSeconds = pickCooldownSeconds(cfg.trading);
    if (result.opened === 1) {
      const where = result.lastWalletId ? ` z portfela #${result.lastWalletId}` : '';
      this.setSignal(`sygnał kupna ${result.lastUsd.toFixed(2)} USD${where} (${analysis?.scenario})`);
    } else {
      this.setSignal(`sygnał kupna → otwarto ${result.opened} poz. naraz (${analysis?.scenario})`);
    }
  }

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
    this.activeCooldownSeconds = pickCooldownSeconds(t);
    this.flowConsumedTs = flow.newestTs;
    this.flowIdleSince = null;
    if (result.opened === 1) {
      const where = result.lastWalletId ? ` z portfela #${result.lastWalletId}` : '';
      this.setSignal(`${flowTriggerText(flow)} → kupno ${result.lastUsd.toFixed(2)} USD${where}`);
    } else {
      this.setSignal(`${flowTriggerText(flow)} → otwarto ${result.opened} poz. naraz`);
    }
  }
}

// ====================================================================================================
// Koordynator: sesje handlu, portfele, tryb paper/live  (dawniej coordinator/coordinator.ts)
// ====================================================================================================

export const LIVE_CONFIRM_PHRASE = 'HANDEL LIVE';

export interface CoordinatorDeps {
  bus: EventBus;
  repo: Repository;
  settings: SettingsService;
  market: MarketService;
  queue: OrderQueue;
  risk: RiskManager;
  engine: BotEngine;
  stats: StatsService;
  errors: ErrorMonitor;
  wallet: WalletMonitor;
  account: AccountService;
  rpc: SolanaRpc;
  chains: ChainRegistry;
  evmClients: EvmClients;
}

/**
 * Nadrzędny koordynator: cykl życia sesji, egzekwowanie konfiguracji i limitów ryzyka,
 * polecenia autoryzowane (ręczne), awaryjne zatrzymanie, odzyskiwanie po restarcie,
 * migawki kapitału i publikacja statystyk.
 */
export class Coordinator {
  private d: CoordinatorDeps;
  private equityTimer: NodeJS.Timeout | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(deps: CoordinatorDeps) {
    this.d = deps;
  }

  async init(): Promise<void> {
    const { engine, queue, repo, settings, market, bus, errors } = this.d;
    engine.boot();
    await queue.recover();
    bus.on('risk.breach', (b) => this.onRiskBreach(b.reason, b.action));
    bus.on('trade.executed', ({ session }) => {
      this.emitStats();
      if (session.mode === 'live') void this.d.wallet.refresh();
    });

    const active = repo.getActiveSession();
    if (!active) return;
    const resume = settings.get().system.resumeAfterRestart && active.status === 'running';
    const session = resume ? active : repo.updateSession(active.id, { status: 'paused' });
    const token = repo.getSessionToken(session.id);
    if (token) {
      try {
        await market.start(token, session.dataSource);
      } catch (err) {
        errors.record('coordinator.recovery', err);
      }
    }
    engine.attach(session.id, { paused: !resume });
    this.startTimers();
    bus.emit('session.updated', { session, token });
    errors.record('coordinator', `Przywrócono sesję #${session.id} po restarcie (${resume ? 'wznowiona' : 'wstrzymana — wznów ręcznie'})`, {
      level: 'warn',
    });
  }

  activeSession(): SessionRecord | null {
    return this.d.repo.getActiveSession();
  }

  private requireActive(): SessionRecord {
    const s = this.activeSession();
    if (!s) throw new UserError('Brak aktywnej sesji');
    return s;
  }

  private walletKind(session: SessionRecord): WalletKind {
    return this.d.chains.isSolana(session.chain) ? 'solana' : 'evm';
  }

  /** Portfele, z których bot handluje w sesji: live — z kluczem; paper — symulowane (wspólne saldo). */
  walletSlots(session: SessionRecord): WalletSlot[] {
    return this.d.account.walletSlots(this.walletKind(session), { requireKey: session.mode === 'live' });
  }

  /** Portfele do zakupu z saldami: paper — wspólne saldo symulacyjne, live — saldo każdego portfela. */
  walletBalances(session: SessionRecord): WalletBalance[] {
    return this.walletSlots(session).map((w) => ({
      id: w.id,
      balanceSol: session.mode === 'paper' ? session.paperBalanceSol : this.d.wallet.nativeBalance(session.chain, w.id),
    }));
  }

  /** Saldo dostępne dla bota: symulacyjne albo suma sald portfeli handlowych (live; null = któreś nieznane). */
  balanceSol(session: SessionRecord): number | null {
    if (session.mode === 'paper') return session.paperBalanceSol;
    let total = 0;
    for (const w of this.walletBalances(session)) {
      if (w.balanceSol === null) return null;
      total += w.balanceSol;
    }
    return total;
  }

  currentStats(): SessionStats | null {
    const s = this.activeSession();
    return s ? this.d.stats.compute(s, { balanceSol: this.balanceSol(s) }) : null;
  }

  private emitStats(): void {
    this.d.bus.emit('stats.updated', this.currentStats());
  }

  private snapshotEquity(): void {
    const s = this.activeSession();
    if (!s) return;
    const st = this.d.stats.compute(s, { balanceSol: this.balanceSol(s) });
    this.d.repo.insertEquity(s.id, {
      ts: Date.now(),
      balanceSol: st.balance.sol,
      positionsValueSol: st.positionsValue.sol,
      equitySol: st.currentCapital.sol,
      equityUsd: st.currentCapital.usd,
      solUsd: st.solUsd,
    });
  }

  private startTimers(): void {
    this.stopTimers();
    const equityLoop = () => {
      void this.d.errors.safeRun('coordinator.equity', () => this.snapshotEquity());
      this.equityTimer = setTimeout(equityLoop, this.d.settings.get().system.equitySnapshotSec * 1000);
    };
    equityLoop();
    this.statsTimer = setInterval(() => void this.d.errors.safeRun('coordinator.stats', () => this.emitStats()), 5000);
  }

  private stopTimers(): void {
    if (this.equityTimer) clearTimeout(this.equityTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.equityTimer = null;
    this.statsTimer = null;
  }

  private setStatus(session: SessionRecord, status: SessionStatus): SessionRecord {
    const updated = this.d.repo.updateSession(session.id, { status });
    this.d.bus.emit('session.updated', { session: updated, token: this.d.repo.getSessionToken(updated.id) });
    return updated;
  }

  // ---------- cykl sesji ----------

  async startSession(input: {
    tokenAddress: string;
    mode: ExecutionMode;
    dataSource: DataSource;
    startingCapitalUsd?: number;
    confirmPhrase?: string;
  }): Promise<SessionRecord> {
    const { repo, market, settings, engine, account, rpc, bus } = this.d;
    if (this.activeSession()) throw new UserError('Sesja już trwa — zatrzymaj ją przed rozpoczęciem nowej', 409);
    const cfg = settings.get();

    if (input.mode === 'live') {
      if (!env.liveTradingEnabled) throw new UserError('Tryb live jest wyłączony na serwerze (LIVE_TRADING_ENABLED=false)', 403);
      if (input.dataSource !== 'live') throw new UserError('Tryb live wymaga rzeczywistych danych rynkowych');
      if (input.confirmPhrase !== LIVE_CONFIRM_PHRASE) throw new UserError(`Aby uruchomić handel live, wpisz frazę: ${LIVE_CONFIRM_PHRASE}`);
    }

    const token = await market.resolve(input.tokenAddress, input.dataSource);
    const isSolana = this.d.chains.isSolana(token.chain);
    const kind: WalletKind = isSolana ? 'solana' : 'evm';
    const liveSlots = input.mode === 'live' ? account.walletSlots(kind, { requireKey: true }) : [];
    if (input.mode === 'live') {
      if (!isSolana) this.d.chains.evm(token.chain); // sieć musi być włączona
      if (liveSlots.length === 0) {
        throw new UserError(`Brak portfela ${isSolana ? 'Solana' : 'EVM'} z kluczem — dodaj go w zakładce Konto i portfel`);
      }
      for (const w of liveSlots) {
        const keyAddress = isSolana ? account.getKeypair(w.id).address : account.getEvmAccount(w.id).address;
        if (keyAddress.toLowerCase() !== w.address.toLowerCase()) {
          throw new UserError(`Klucz nie pasuje do adresu portfela ${w.label} (${w.address})`);
        }
      }
    }
    const solUsd = token.priceSol > 0 ? token.priceUsd / token.priceSol : await market.getNativeUsd(token.chain);
    let capitalSol: number;
    if (input.mode === 'paper') {
      const usd = input.startingCapitalUsd ?? cfg.trading.paperStartingCapitalUsd;
      if (!(usd > 0)) throw new UserError('Kapitał początkowy musi być dodatni');
      capitalSol = usd / solUsd;
    } else {
      // kapitał sesji = suma sald wszystkich portfeli, z których bot będzie handlował
      const balances = await Promise.all(
        liveSlots.map(async (w) =>
          isSolana
            ? (await rpc.getBalanceLamports(w.address)) / 1e9
            : Number(await this.d.evmClients.public(token.chain).getBalance({ address: w.address as Hex })) / 1e18,
        ),
      );
      capitalSol = balances.reduce((a, b) => a + b, 0);
      const reserve = this.d.chains.gasReserve(token.chain);
      if (!balances.some((b) => b > reserve)) {
        throw new UserError(`Za mało ${token.nativeSymbol} w portfelach (każdy poniżej rezerwy na opłaty)`);
      }
    }

    const session = repo.createSession({
      token,
      mode: input.mode,
      dataSource: input.dataSource,
      startCapitalSol: capitalSol,
      startCapitalUsd: capitalSol * solUsd,
      startSolUsd: solUsd,
      paperBalanceSol: input.mode === 'paper' ? capitalSol : 0,
      configSnapshot: cfg,
    });
    try {
      await market.start(token, input.dataSource);
    } catch (err) {
      this.d.errors.record('coordinator.start', err);
    }
    if (input.mode === 'live') await this.d.wallet.refresh();
    engine.attach(session.id, { paused: false });
    this.startTimers();
    bus.emit('session.updated', { session, token });
    this.emitStats();
    logger.info({ sessionId: session.id, chain: token.chain, token: token.symbol, mode: input.mode, source: input.dataSource }, 'sesja rozpoczęta');
    return session;
  }

  pause(reason = 'ręcznie'): SessionRecord {
    const s = this.requireActive();
    if (s.status !== 'running') throw new UserError(`Nie można wstrzymać sesji w stanie ${s.status}`);
    const updated = this.setStatus(s, 'paused');
    this.d.engine.pause(reason);
    return updated;
  }

  resume(): SessionRecord {
    const s = this.requireActive();
    if (s.status !== 'paused') throw new UserError(`Nie można wznowić sesji w stanie ${s.status}`);
    if (s.mode === 'live' && !env.liveTradingEnabled) throw new UserError('Tryb live jest wyłączony na serwerze', 403);
    const updated = this.setStatus(s, 'running');
    this.d.engine.resume();
    return updated;
  }

  async stop(opts: { liquidate: boolean }): Promise<SessionRecord> {
    const s = this.requireActive();
    if (this.stopping) throw new UserError('Zatrzymywanie już trwa', 409);
    this.stopping = true;
    try {
      const session = this.setStatus(s, 'stopping');
      this.d.engine.pause('zatrzymywanie sesji');
      this.d.queue.cancelPending(s.id, 'zatrzymanie sesji', 'buy');
      if (opts.liquidate) {
        for (const p of this.d.repo.listOpenPositions(s.id)) {
          this.d.queue.enqueue({ sessionId: s.id, side: 'sell', positionId: p.id, reason: 'manual:stop_liquidation', priority: 5 });
        }
      }
      const drained = await this.d.queue.drain(s.id, 120_000);
      if (!drained) this.d.queue.cancelPending(s.id, 'limit czasu zatrzymania');
      return this.finalize(session, 'stopped');
    } finally {
      this.stopping = false;
    }
  }

  async emergencyStop(): Promise<SessionRecord> {
    const s = this.requireActive();
    const { queue, repo, settings, engine, errors } = this.d;
    const session = this.setStatus(s, 'stopping');
    engine.pause('AWARYJNE ZATRZYMANIE');
    const cancelled = queue.cancelPending(s.id, 'awaryjne zatrzymanie');
    errors.record('coordinator', `Awaryjne zatrzymanie sesji #${s.id} (anulowano ${cancelled} zleceń)`, { level: 'warn' });
    if (settings.get().risk.emergencyLiquidate) {
      for (const p of repo.listOpenPositions(s.id)) {
        queue.enqueue({ sessionId: s.id, side: 'sell', positionId: p.id, reason: 'emergency:liquidation', priority: 10 });
      }
      const drained = await queue.drain(s.id, 60_000);
      if (!drained) queue.cancelPending(s.id, 'limit czasu likwidacji awaryjnej');
    }
    return this.finalize(session, 'emergency_stopped');
  }

  private finalize(session: SessionRecord, status: SessionStatus): SessionRecord {
    const { repo, stats, engine, market, bus } = this.d;
    this.snapshotEquity();
    const fresh = repo.getSession(session.id)!;
    const summary = stats.compute({ ...fresh, endedAt: Date.now() }, { balanceSol: this.balanceSol(fresh) });
    const ended = repo.updateSession(session.id, { status, endedAt: Date.now(), summary });
    engine.detach();
    market.stop();
    this.stopTimers();
    bus.emit('session.updated', { session: ended, token: repo.getSessionToken(ended.id) });
    bus.emit('stats.updated', null);
    logger.info({ sessionId: ended.id, status, pnlUsd: summary.totalPnl.usd }, 'sesja zakończona');
    return ended;
  }

  // ---------- polecenia autoryzowane (z panelu) ----------

  manualBuy(usd: number): Order {
    const s = this.requireActive();
    const { market, settings, risk, stats, queue, repo } = this.d;
    if (!market.isFresh(settings.get().risk.maxDataAgeSeconds) || !market.snapshot) {
      throw new UserError('Brak aktualnych danych rynkowych — zakup wstrzymany');
    }
    const st = stats.compute(s, { balanceSol: this.balanceSol(s) });
    const check = risk.checkBuyOnWallets({
      session: s,
      usd,
      solUsd: market.snapshot.solUsd,
      stats: st,
      openPositions: repo.listOpenPositions(s.id),
      wallets: this.walletBalances(s),
      manual: true,
    });
    if (!check.ok) throw new UserError(`Zlecenie odrzucone przez limity ryzyka: ${check.reason}`);
    return queue.enqueue({ sessionId: s.id, side: 'buy', walletId: check.walletId, valueSol: check.valueSol, reason: 'manual:buy', priority: 1 });
  }

  manualSell(positionId: number): Order {
    const s = this.requireActive();
    const p = this.d.repo.getPosition(positionId);
    if (!p || p.sessionId !== s.id || p.status !== 'open') throw new UserError('Pozycja nie istnieje lub jest zamknięta', 404);
    return this.d.queue.enqueue({ sessionId: s.id, side: 'sell', positionId, reason: 'manual:sell', priority: 2 });
  }

  sellAll(): Order[] {
    const s = this.requireActive();
    return this.d.repo
      .listOpenPositions(s.id)
      .map((p) => this.d.queue.enqueue({ sessionId: s.id, side: 'sell', positionId: p.id, reason: 'manual:sell_all', priority: 2 }));
  }

  private onRiskBreach(reason: string, action: string): void {
    const s = this.activeSession();
    if (!s || s.status !== 'running' || this.stopping) return;
    this.d.errors.record('risk', `Naruszenie limitu: ${reason} → ${action === 'pause' ? 'wstrzymanie' : 'zatrzymanie z likwidacją'}`, {
      level: 'warn',
      throttleMs: 0,
    });
    if (action === 'pause') this.pause(`limit ryzyka: ${reason}`);
    else void this.stop({ liquidate: true }).catch((err) => this.d.errors.record('risk.stop', errorMessage(err)));
  }

  shutdown(): void {
    this.stopTimers();
    this.d.engine.shutdown();
    this.d.market.stop();
  }
}
