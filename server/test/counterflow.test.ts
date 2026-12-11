import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { FlowTrade, MarketAnalysis, MarketSnapshot, Position, TradingConfig } from '../../shared/types.ts';
import { DEFAULT_TACTICS } from '../../shared/tactics.ts';
import { createApp, stopServices } from '../src/app.ts';
import { useLegacySizing } from './legacySizing.ts';
import { DEFAULT_SETTINGS } from '../src/config/schema.ts';
import { sleep } from '../src/core/util.ts';
import { adaptFlowThresholds, dynamicLevels, evaluateFlowEntry, evaluateFlowExit, flowActivity, flowConfig, isQuietMarket, lastTradeSignal, pickFlowExit, readFlow, tradesWord } from '../src/engine/trading.ts';
import { cacheRefreshMs, pairLiquidityUsd } from '../src/market/liveProvider.ts';

// Taktyka Kontra: reakcja na transakcje na rynku (wszystkie, także z własnych portfeli), losowa kwota, dynamiczne TP/SL.
// dawne kwoty ($0,20–1,50) — testy sprawdzają logikę wejścia, nie domyślną wielkość transakcji
const cfg: TradingConfig = { ...DEFAULT_SETTINGS.trading, ...DEFAULT_TACTICS.counterflow, maxOpenPositions: 3, minTradeUsd: 0.2, maxTradeUsd: 1.5, fixedTradeUsd: 0.5 };
const now = 1_000_000_000;

let seq = 0;
const trade = (side: FlowTrade['side'], usd: number, agoSec = 5, over: Partial<FlowTrade> = {}): FlowTrade => ({
  id: `t${++seq}`,
  ts: now - agoSec * 1000,
  side,
  usd,
  priceUsd: 0.0001,
  wallet: `w${seq}`,
  own: false,
  ...over,
});

const snapshot: MarketSnapshot = {
  ts: now,
  priceUsd: 0.0001,
  priceSol: 0.0001 / 150,
  solUsd: 150,
  liquidityUsd: 50_000,
  volume5mUsd: 100,
  volume1hUsd: 1000,
  volume24hUsd: 10_000,
  buys5m: 5,
  sells5m: 3,
  priceChange5mPct: 0,
  priceChange1hPct: 0,
};

const position = (over: Partial<Position> = {}): Position => ({
  id: 1,
  sessionId: 1,
  walletId: 0,
  status: 'open',
  openedAt: now - 120_000,
  closedAt: null,
  amount: 1000,
  decimals: 6,
  entryPriceSol: 0.001,
  entryPriceUsd: 0.15,
  costSol: 1,
  peakPriceSol: 0.001,
  exitPriceSol: null,
  exitPriceUsd: null,
  proceedsSol: null,
  realizedPnlSol: null,
  realizedPnlUsd: null,
  feesSol: 0,
  exitReason: null,
  ...over,
});

const analysis = (volatilityPct: number, insufficientData = false): MarketAnalysis => ({
  ts: now,
  scenario: 'BASE_BUILDING',
  confidence: 0.8,
  insufficientData,
  sampleSize: 30,
  reasons: [],
  metrics: { trendSlopePct: 0, trendR2: 0, direction: 'flat', momentumPct: 0, accelerationPct: 0, volatilityPct, amplitudePct: 0, volumeWindowUsd: 0, volumeRatio: 1, liquidityUsd: 50_000, drawdownPct: 0 },
});

test('fala sprzedaży → sygnał kupna; transakcje z własnych portfeli też się liczą, małe i stare nie', () => {
  const sells = [trade('sell', 1.2), trade('sell', 1), trade('sell', 1.5)];
  assert.equal(readFlow(sells, { now, consumedTs: 0, cfg }).signal, 'buy');
  // obca i własna się liczą, poniżej progu i spoza okna nie → 2 sprzedaże, za mało na sygnał
  const noisy = [trade('sell', 1.2), trade('sell', 1, 5, { own: true }), trade('sell', 0.5), trade('sell', 3, 120)];
  const r = readFlow(noisy, { now, consumedTs: 0, cfg });
  assert.equal(r.signal, null);
  assert.equal(r.sells, 2);
  // trzecia sprzedaż — z portfela bota albo użytkownika — domyka serię
  assert.equal(readFlow([...noisy, trade('sell', 2, 4, { own: true })], { now, consumedTs: 0, cfg }).signal, 'buy');
});

test('strategia adaptacyjna: progi ze zmienności (progi z panelu), ostrożność przy wash tradingu, wyższy próg blokuje sygnał', () => {
  const base: TradingConfig = { ...cfg, flowTriggerCount: 3, flowDominance: 1.5, buyCooldownSeconds: 20, buyCooldownMaxSeconds: 60, adaptiveVolatilityHigh: 15, adaptiveVolatilityLow: 4 };
  const hi = adaptFlowThresholds({ cfg: base, analysis: analysis(20), trades: [] });
  assert.deepEqual([hi.regime, hi.flowTriggerCount, hi.flowDominance, hi.buyCooldownSeconds], ['high', 4, 1.8, 26]);
  const lo = adaptFlowThresholds({ cfg: base, analysis: analysis(2), trades: [] });
  assert.deepEqual([lo.regime, lo.flowTriggerCount, lo.flowDominance, lo.buyCooldownSeconds], ['low', 2, 1.2, 14]);
  assert.equal(adaptFlowThresholds({ cfg: base, analysis: analysis(8), trades: [] }).regime, 'normal');
  // próg z panelu: przy „Wysoka zmienność od” = 25% te same 20% to zwykły rynek
  assert.equal(adaptFlowThresholds({ cfg: { ...base, adaptiveVolatilityHigh: 25 }, analysis: analysis(20), trades: [] }).regime, 'normal');
  // za mało danych analizy → progi bez zmian
  const none = adaptFlowThresholds({ cfg: base, analysis: analysis(20, true), trades: [] });
  assert.deepEqual([none.regime, none.volatilityPct, none.flowTriggerCount], ['normal', null, 3]);
  // prawie równy obrót kupna i sprzedaży w 6 ostatnich transakcjach → ostrzejsza przewaga i dłuższy odstęp
  const wash = [trade('sell', 2), trade('buy', 2), trade('sell', 2), trade('buy', 2), trade('sell', 2), trade('buy', 2)];
  const w = adaptFlowThresholds({ cfg: base, analysis: null, trades: wash });
  assert.deepEqual([w.washLike, w.flowDominance, w.buyCooldownSeconds], [true, 1.95, 24]);
  // podniesiony próg naprawdę decyduje o sygnale: 3 sprzedaże z rzędu nie wystarczą, gdy adaptacja wymaga 4
  const sells3 = [trade('sell', 1.2), trade('sell', 1), trade('sell', 1.5)];
  assert.equal(readFlow(sells3, { now, consumedTs: 0, cfg: base }).signal, 'buy');
  assert.equal(readFlow(sells3, { now, consumedTs: 0, cfg: { ...base, flowTriggerCount: hi.flowTriggerCount, flowDominance: hi.flowDominance } }).signal, null);
});

test('przewaga strony: przy podobnym obrocie kupna i sprzedaży nie ma sygnału', () => {
  const mixed = [trade('sell', 1), trade('sell', 1), trade('sell', 1), trade('buy', 2.5)];
  assert.equal(readFlow(mixed, { now, consumedTs: 0, cfg }).signal, null); // 3 USD < 1,5 × 2,5 USD
  const buys = [trade('buy', 2), trade('buy', 2), trade('buy', 2.2), trade('sell', 1)];
  assert.equal(readFlow(buys, { now, consumedTs: 0, cfg }).signal, 'sell');
});

test('po reakcji bota ta sama fala nie daje kolejnego sygnału', () => {
  const sells = [trade('sell', 1, 9), trade('sell', 1, 8), trade('sell', 1, 7)];
  const first = readFlow(sells, { now, consumedTs: 0, cfg });
  assert.equal(first.signal, 'buy');
  assert.equal(readFlow(sells, { now, consumedTs: first.newestTs, cfg }).signal, null);
});

test('seria z rzędu: 3 ostatnie sprzedaże → kupno, nawet gdy w oknie kupna mają większy obrót', () => {
  // ruchliwy token: dużo kupna wcześniej, potem trzy sprzedaże pod rząd (środkowa z własnego portfela — też się liczy)
  const busy = [trade('buy', 40, 30), trade('buy', 25, 25), trade('sell', 3, 20), trade('buy', 9, 15), trade('sell', 1.5, 9), trade('sell', 2, 8, { own: true }), trade('sell', 1.2, 7)];
  const r = readFlow(busy, { now, consumedTs: 0, cfg });
  assert.equal(r.signal, 'buy');
  assert.equal(r.trigger, 'streak');
  assert.deepEqual(r.streak, { side: 'sell', count: 3, usd: 4.7 });
  assert.ok(Math.abs(r.avgTriggerUsd - 4.7 / 3) < 1e-9);
  // dwie z rzędu to za mało na kupno (a kupna przeważają obrotem w oknie, więc to raczej sygnał sprzedaży)
  const two = readFlow(busy.slice(0, -1), { now, consumedTs: 0, cfg });
  assert.equal(two.streak?.count, 2);
  assert.equal(two.signal, 'sell');
  assert.equal(two.trigger, 'wave');
  // trzy kupna z rzędu → sygnał sprzedaży
  const buys = readFlow([trade('sell', 50, 20), trade('buy', 1, 9), trade('buy', 1, 8), trade('buy', 1, 7)], { now, consumedTs: 0, cfg });
  assert.equal(buys.signal, 'sell');
  assert.equal(buys.trigger, 'streak');
});

test('płynność tokena na krzywej pump.fun szacowana z ceny, gdy DexScreener jej nie podaje', () => {
  // JEFFLE: kapitalizacja ~6,2 tys. USD przy SOL ~71,7 USD → ~23 SOL w krzywej → ~3,3 tys. USD płynności
  const est = pairLiquidityUsd({ dexId: 'pumpfun', priceNative: '0.0000000871', priceUsd: '0.000006244' });
  assert.ok(est > 3000 && est < 3600, `szacunek ${est}`);
  assert.equal(pairLiquidityUsd({ dexId: 'pumpfun', priceNative: String(30 / 1_073_000_000), priceUsd: '0.0000028' }), 0); // świeży token
  assert.equal(pairLiquidityUsd({ dexId: 'raydium', liquidity: { usd: 12_345 }, priceNative: '1', priceUsd: '1' }), 12_345);
  assert.equal(pairLiquidityUsd({ dexId: 'meteora', priceNative: '1', priceUsd: '1' }), 0);
});

test('transakcje z GeckoTerminal pobierane tuż po wygaśnięciu cache odpowiedzi', () => {
  const h = (cc: string, age?: number) => new Headers({ 'cache-control': cc, ...(age !== undefined ? { age: String(age) } : {}) });
  assert.equal(cacheRefreshMs(h('max-age=30, public, must-revalidate, s-maxage=30', 12)), 19_500);
  assert.equal(cacheRefreshMs(h('max-age=30, public, s-maxage=30')), 31_500);
  assert.equal(cacheRefreshMs(h('s-maxage=30', 29)), 4000);
  assert.equal(cacheRefreshMs(h('no-store')), undefined);
});

test('kwota zakupu losowa: od min. kwoty do mniejszej z maks. kwoty i średniej sprzedaży', () => {
  const flow = readFlow([trade('sell', 1), trade('sell', 1), trade('sell', 1)], { now, consumedTs: 0, cfg });
  const lo = evaluateFlowEntry({ flow, snapshot, openPositions: [], lastBuyAt: null, now, cfg, rng: () => 0 });
  const hi = evaluateFlowEntry({ flow, snapshot, openPositions: [], lastBuyAt: null, now, cfg, rng: () => 0.999 });
  assert.equal(lo.action, 'buy');
  assert.equal(hi.action, 'buy');
  if (lo.action === 'buy' && hi.action === 'buy') {
    assert.equal(lo.usd, cfg.minTradeUsd);
    assert.ok(hi.usd <= 1 && hi.usd > 0.9, `górna granica = średnia sprzedaż 1 USD, było ${hi.usd}`);
  }
  // cooldown i brak sygnału blokują
  assert.equal(evaluateFlowEntry({ flow, snapshot, openPositions: [], lastBuyAt: now - 5000, now, cfg }).action, 'skip');
  const quiet = readFlow([trade('sell', 1)], { now, consumedTs: 0, cfg });
  assert.equal(evaluateFlowEntry({ flow: quiet, snapshot, openPositions: [], lastBuyAt: null, now, cfg }).action, 'skip');
});

test('dynamiczne TP/SL: rosną ze zmiennością, TP zawsze pokrywa koszt wyjścia', () => {
  const calm = dynamicLevels({ analysis: analysis(0.5), trades: [], now, cfg, timeframeSec: 60, costSol: 0.005 });
  const wild = dynamicLevels({ analysis: analysis(4), trades: [], now, cfg, timeframeSec: 60, costSol: 0.005 });
  assert.ok(wild.takeProfitPct > calm.takeProfitPct);
  assert.ok(wild.stopLossPct > calm.stopLossPct);
  assert.ok(calm.takeProfitPct >= calm.exitCostPct + 0.5);
  assert.ok(wild.stopLossPct < cfg.hardStopLossPct);
  // bez analizy świec: zmienność z rozrzutu cen ostatnich transakcji
  const prices = [1, 1.04, 0.97, 1.02, 1.08].map((p, i) => trade('buy', 2, 10 + i, { priceUsd: p * 0.0001 }));
  const fromTrades = dynamicLevels({ analysis: analysis(0, true), trades: prices, now, cfg, timeframeSec: 60, costSol: 0.005 });
  assert.ok(fromTrades.volatilityPct > 4 && fromTrades.volatilityPct < 6, `zmienność ${fromTrades.volatilityPct}`);
});

test('wyjście: dynamiczne TP/SL po min. czasie; fala kupna sprzedaje najlepszą pozycję, choćby na stracie', () => {
  // progi TP/SL mają niewielki losowy rozrzut per pozycja (±20%, patrz exitLevelJitter) — ceny tu dają zapas
  // ponad najgorszy wariant rozrzutu, żeby test nie zależał od id pozycji
  const levels = { takeProfitPct: 8, stopLossPct: 5, volatilityPct: 4, exitCostPct: 1.6 };
  assert.equal(evaluateFlowExit({ position: position(), priceSol: 0.0011, levels, now, cfg }), 'strategy:exit:dynamic_take_profit');
  assert.equal(evaluateFlowExit({ position: position(), priceSol: 0.0009, levels, now, cfg }), 'strategy:exit:dynamic_stop_loss');
  assert.equal(evaluateFlowExit({ position: position({ openedAt: now - 2000 }), priceSol: 0.0011, levels, now, cfg }), null);
  const loser = position({ id: 1, costSol: 1.2 }); // −17%
  const small = position({ id: 2, costSol: 0.99 }); // +1% — poniżej kosztów wyjścia
  const winner = position({ id: 3, costSol: 0.95 }); // +5,3%
  const pick = pickFlowExit({ positions: [loser, small, winner], priceSol: 0.001, now, cfg, levelsFor: () => levels });
  assert.equal(pick?.id, 3);
  // bez zyskownej pozycji kontra i tak sprzedaje — tę z najmniejszą stratą (small, +1%, zamiast loser, −17%) —
  // transakcje nie mogą stać w miejscu czekając na plus (patrz pickFlowExit)
  assert.equal(pickFlowExit({ positions: [loser, small], priceSol: 0.001, now, cfg, levelsFor: () => levels })?.id, 2);
  // nic do sprzedania tylko wtedy, gdy brak otwartych pozycji
  assert.equal(pickFlowExit({ positions: [], priceSol: 0.001, now, cfg, levelsFor: () => levels }), null);
});

// --- przebieg w silniku: sesja paper na symulatorze, transakcje wstrzyknięte do feedu
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-cf-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
useLegacySizing(ctx);
after(async () => {
  await stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(50);
  }
  throw new Error('timeout');
}

test('ryzyko: remis w zajętości portfeli rozkłada zakupy po kolei, nie zawsze na ten sam portfel', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', { ...DEFAULT_TACTICS.counterflow, maxOpenPositions: 10, maxPositionsPerWallet: 0 });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });
  const stats = ctx.coordinator.currentStats()!;
  const wallets = [0, 1, 2].map((id) => ({ id, balanceSol: 1 }));
  const picks: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = ctx.risk.checkBuyOnWallets({ session, usd: 0.3, solUsd: 150, stats, openPositions: [], wallets, manual: false });
    assert.equal(r.ok, true, JSON.stringify(r));
    if (r.ok) picks.push(r.walletId);
  }
  // wszystkie portfele mają 0 otwartych pozycji (remis) — bez karuzeli zawsze wygrywałby portfel #0
  assert.ok(new Set(picks).size > 1, `karuzela powinna rozkładać zakupy, wybrano tylko: ${[...new Set(picks)]}`);
  await ctx.coordinator.stop({ liquidate: true });
});

test('silnik: liczy też transakcje z własnych portfeli, po 3 sprzedażach z rzędu kupuje i publikuje TP/SL', async () => {
  await ctx.coordinator.init();
  // wysoki próg kwoty, żeby losowe transakcje symulatora nie dawały sygnałów; silnik oceniamy ręcznie
  ctx.settings.update('trading', { ...DEFAULT_TACTICS.counterflow, flowMinTradeUsd: 50, flowQuietEnabled: false, evaluationIntervalSeconds: 300, minLiquidityUsd: 0 });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });
  await waitFor(() => ctx.market.tradesFresh(30));

  const t = Date.now();
  const sell = (agoSec: number, own: boolean): FlowTrade => ({ id: `inj-${agoSec}`, ts: t - agoSec * 1000, side: 'sell', usd: 60, priceUsd: 0.0001, wallet: own ? 'mine' : `x${agoSec}`, own });

  // dwie sprzedaże (własna i obca) to jeszcze za mało
  ctx.market.trades.push(sell(3, true), sell(2, false));
  ctx.engine.evaluate();
  assert.equal(ctx.queue.activeOrders(session.id).length, 0, 'dwie sprzedaże nie powinny wywołać kupna');
  assert.ok(ctx.engine.snapshot().flow, 'podsumowanie przepływu w stanie bota');

  // trzecia, znów z własnego portfela, domyka serię → kupno
  ctx.market.trades.push(sell(1, true));
  ctx.engine.evaluate();
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 1);
  const flow = ctx.engine.snapshot().flow!;
  assert.ok(flow.takeProfitPct >= 3 && flow.stopLossPct >= 3);
  assert.match(ctx.engine.snapshot().lastSignal ?? '', /3 sprzedaże z rzędu .* → kupno/);
  const buy = ctx.repo.listTrades({ sessionId: session.id, limit: 5 }).find((x) => x.side === 'buy');
  assert.ok(buy, 'kupno w księdze');

  await ctx.coordinator.stop({ liquidate: true });
});

test('silnik: przy włączonej strategii adaptacyjnej decyzję o kupnie podejmuje evaluateFlowEntryAdaptive, kwota w granicach min–max', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', {
    ...DEFAULT_TACTICS.counterflow,
    flowMinTradeUsd: 50,
    flowQuietEnabled: false,
    evaluationIntervalSeconds: 300,
    minLiquidityUsd: 0,
    useAdaptiveStrategy: true,
  });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });
  await waitFor(() => ctx.market.tradesFresh(30));

  const t = Date.now();
  for (const ago of [3, 2, 1]) ctx.market.trades.push({ id: `ad-${ago}`, ts: t - ago * 1000, side: 'sell', usd: 60, priceUsd: 0.0001, wallet: `x${ago}`, own: false });
  ctx.engine.evaluate();
  assert.equal(ctx.engine.state === 'ERROR', false, `silnik w błędzie: ${ctx.engine.snapshot().lastError}`);
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length >= 1);
  const buy = ctx.repo.listTrades({ sessionId: session.id, limit: 5 }).find((x) => x.side === 'buy')!;
  assert.match(buy.reason, /^strategy:entry:counterflow:adapt:/, 'zakup z gałęzi adaptacyjnej');
  const cfg = ctx.settings.get().trading;
  assert.ok(buy.valueUsd <= cfg.maxTradeUsd + 0.01, `kwota ${buy.valueUsd} USD powyżej maksimum ${cfg.maxTradeUsd} USD`);

  await ctx.coordinator.stop({ liquidate: true });
  ctx.settings.update('trading', { useAdaptiveStrategy: false });
});

test('silnik: strategia adaptacyjna przy dużej zmienności podnosi próg sygnału — 3 sprzedaże za mało, 4 kupują', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', {
    ...DEFAULT_TACTICS.counterflow,
    flowMinTradeUsd: 50,
    flowTriggerCount: 3,
    flowQuietEnabled: false,
    flowIdleEnabled: false,
    evaluationIntervalSeconds: 300,
    minLiquidityUsd: 0,
    useAdaptiveStrategy: true,
    adaptiveVolatilityHigh: 15,
    adaptiveVolatilityLow: 4,
  });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });
  await waitFor(() => ctx.market.tradesFresh(30));

  const t = Date.now();
  const sell = (ago: number): FlowTrade => ({ id: `hv-${ago}`, ts: t - ago * 1000, side: 'sell', usd: 60, priceUsd: 0.0001, wallet: `x${ago}`, own: false });
  ctx.market.trades.push(sell(4), sell(3), sell(2));
  ctx.market.analysis = analysis(40); // zmienność 40% > „Wysoka zmienność od” 15% → próg 3 + 1 = 4
  ctx.engine.evaluate();
  assert.equal(ctx.queue.activeOrders(session.id).length, 0, '3 sprzedaże przy podniesionym progu nie powinny kupić');
  assert.equal(ctx.engine.snapshot().flow?.triggerCount, 4, 'panel pokazuje próg po adaptacji');

  ctx.market.trades.push(sell(1));
  ctx.market.analysis = analysis(40);
  ctx.engine.evaluate();
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length >= 1);
  const buy = ctx.repo.listTrades({ sessionId: session.id, limit: 5 }).find((x) => x.side === 'buy')!;
  assert.match(buy.reason, /^strategy:entry:counterflow:adapt:4_sells/);

  await ctx.coordinator.stop({ liquidate: true });
  ctx.settings.update('trading', { useAdaptiveStrategy: false });
});

test('silnik: po dłuższej bezczynności reaguje na ostatnią transakcję na rynku', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', {
    ...DEFAULT_TACTICS.counterflow,
    flowMinTradeUsd: 50,
    flowQuietEnabled: false,
    evaluationIntervalSeconds: 300,
    minLiquidityUsd: 0,
    flowIdleEnabled: true,
    flowIdleSeconds: 5,
  });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });
  await waitFor(() => ctx.market.tradesFresh(30));

  const t = Date.now();
  // jedna sprzedaż — za mało na normalny sygnał (próg: 3 z rzędu), ale to jedyny ruch na rynku
  ctx.market.trades.push({ id: 'idle-1', ts: t - 1000, side: 'sell', usd: 60, priceUsd: 0.0001, wallet: 'z1', own: false });
  ctx.engine.evaluate();
  assert.equal(ctx.queue.activeOrders(session.id).length, 0, 'jedna sprzedaż sama z siebie nie daje sygnału');

  await sleep(5200);
  ctx.engine.evaluate(); // bezczynność dłuższa niż flowIdleSeconds → bot reaguje na ostatnią (jedyną) transakcję
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 1);
  assert.match(ctx.engine.snapshot().lastSignal ?? '', /bezczynność.*kupno/);

  await ctx.coordinator.stop({ liquidate: true });
});

test('silnik: sygnał sprzedaży bez żadnej pozycji nie blokuje bota na zawsze — po bezczynności i tak kupuje', async () => {
  await ctx.coordinator.init();
  // flowTriggerCount: 1 — jak w realnej, bardzo czułej konfiguracji: każda pojedyncza transakcja od razu daje sygnał
  ctx.settings.update('trading', {
    ...DEFAULT_TACTICS.counterflow,
    flowMinTradeUsd: 50,
    flowTriggerCount: 1,
    flowQuietEnabled: false,
    evaluationIntervalSeconds: 300,
    minLiquidityUsd: 0,
    flowIdleEnabled: true,
    flowIdleSeconds: 5,
  });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });
  await waitFor(() => ctx.market.tradesFresh(30));

  const t = Date.now();
  // rynek kupuje → sygnał sprzedaży, ale bot nie ma żadnej pozycji — bez poprawki sygnał ten trzymałby
  // licznik bezczynności wiecznie wyzerowany i bot nigdy by nie spróbował kupić
  ctx.market.trades.push({ id: 'deadlock-1', ts: t - 1000, side: 'buy', usd: 60, priceUsd: 0.0001, wallet: 'z1', own: false });
  ctx.engine.evaluate();
  assert.equal(ctx.queue.activeOrders(session.id).length, 0, 'sygnał sprzedaży bez pozycji nie ma czego sprzedać');
  assert.match(ctx.engine.snapshot().lastSignal ?? '', /nie mam pozycji do sprzedania/);

  await sleep(5200);
  ctx.engine.evaluate(); // bezczynność dłuższa niż flowIdleSeconds → mimo wiszącego sygnału sprzedaży bot próbuje kupić
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 1);
  assert.match(ctx.engine.snapshot().lastSignal ?? '', /bezczynność.*kupno/);

  await ctx.coordinator.stop({ liquidate: true });
});

test('odmiana liczby transakcji w opisach sygnału', () => {
  assert.deepEqual(
    [1, 3, 5, 12, 22, 25].map((n) => tradesWord(n, 'sell')),
    ['1 sprzedaż', '3 sprzedaże', '5 sprzedaży', '12 sprzedaży', '22 sprzedaże', '25 sprzedaży'],
  );
  assert.deepEqual(
    [1, 4, 5].map((n) => tradesWord(n, 'buy')),
    ['1 kupno', '4 kupna', '5 kupien'],
  );
});

test('strumień do panelu (onAny) dostaje transakcje rynku na żywo', () => {
  const seen: string[] = [];
  const off = ctx.bus.onAny((name) => seen.push(name));
  ctx.bus.emit('market.trades', { trades: [trade('sell', 2)], replace: false });
  off();
  assert.ok(seen.includes('market.trades'));
});

test('cichy rynek: wykrywanie z histerezą, niższe progi i ciaśniejszy TP', () => {
  // zwykły próg 1 USD, cicho poniżej 5 transakcji w 300 s
  const few = [trade('sell', 3, 200), trade('buy', 2, 120), trade('sell', 0.4, 40), trade('sell', 0.3, 20)];
  const act = flowActivity(few, now, cfg);
  assert.equal(act, 2, 'liczą się tylko transakcje od zwykłego progu');
  assert.equal(isQuietMarket(act, cfg, false), true);
  assert.equal(isQuietMarket(6, cfg, true), true, 'wyjście dopiero od 1,5× progu (8)');
  assert.equal(isQuietMarket(8, cfg, true), false);
  assert.equal(isQuietMarket(2, { ...cfg, flowQuietEnabled: false }, false), false);

  // na cichym rynku dwie małe sprzedaże z rzędu w 5-min oknie dają kupno; przy zwykłych progach nic
  assert.equal(readFlow(few, { now, consumedTs: 0, cfg }).signal, null);
  const quiet = readFlow(few, { now, consumedTs: 0, cfg: flowConfig(cfg, true) });
  assert.equal(quiet.signal, 'buy');
  assert.equal(quiet.streak?.count, 2);

  // TP na cichym rynku bliżej, ale ciągle ponad kosztami wyjścia
  const normal = dynamicLevels({ analysis: analysis(10), trades: [], now, cfg, timeframeSec: 60, costSol: 0.005 });
  const tight = dynamicLevels({ analysis: analysis(10), trades: [], now, cfg, timeframeSec: 60, costSol: 0.005, quiet: true });
  assert.ok(tight.takeProfitPct < normal.takeProfitPct, `cichy rynek powinien dawać ciaśniejszy TP (${tight.takeProfitPct} vs ${normal.takeProfitPct})`);
  assert.ok(tight.takeProfitPct >= tight.exitCostPct + 1.5);
});

test('zlecenia samego bota liczą się do sygnału i do ruchu na rynku', () => {
  const qc = flowConfig(cfg, true);
  // bot kupił dwa razy po 0,25 USD (powyżej progu cichego rynku) — to daje mu sygnał sprzedaży jak każda inna transakcja
  const own = [trade('buy', 0.25, 30, { own: true, bot: true }), trade('buy', 0.27, 10, { own: true, bot: true })];
  assert.equal(readFlow(own, { now, consumedTs: 0, cfg: qc }).signal, 'sell');
  assert.equal(flowActivity([trade('buy', 5, 10, { bot: true })], now, cfg), 1);
  // ta sama transakcja z Twojego portfela, ale nie od bota — też się liczy
  assert.equal(readFlow([trade('buy', 0.25, 30, { own: true }), trade('buy', 0.27, 10, { own: true })], { now, consumedTs: 0, cfg: qc }).signal, 'sell');
});

test('bezczynność: lastTradeSignal mapuje ostatnią transakcję na sygnał bota', () => {
  assert.equal(lastTradeSignal([], cfg, now), null);
  // rynek ostatnio sprzedawał → bot ma kupić
  const sellThenOlderBuy = [trade('buy', 5, 50), trade('sell', 2, 5)];
  assert.deepEqual(lastTradeSignal(sellThenOlderBuy, cfg, now), { signal: 'buy', usd: 2 });
  // rynek ostatnio kupował → bot ma sprzedać
  const buyThenOlderSell = [trade('sell', 5, 50), trade('buy', 3, 5)];
  assert.deepEqual(lastTradeSignal(buyThenOlderSell, cfg, now), { signal: 'sell', usd: 3 });
  // transakcje poniżej progu kwoty są pomijane
  assert.equal(lastTradeSignal([trade('sell', 0.01, 5)], cfg, now), null);
});

test('tryb cichy tylko luzuje progi — łagodniejsze zwykłe ustawienia zostają', () => {
  const loose = { ...cfg, flowMinTradeUsd: 0, flowTriggerCount: 1, flowWindowSeconds: 600 };
  const q = flowConfig(loose, true);
  assert.equal(q.flowMinTradeUsd, 0);
  assert.equal(q.flowTriggerCount, 1);
  assert.equal(q.flowWindowSeconds, 600);
  const strict = flowConfig(cfg, true);
  assert.deepEqual([strict.flowMinTradeUsd, strict.flowTriggerCount, strict.flowWindowSeconds], [0.2, 2, 300]);
});

test('silnik: sygnał sprzedaży omija pozycję z portfela zablokowanego pod callout — sprzedaje inną, nie zawiesza się', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', {
    ...DEFAULT_TACTICS.counterflow,
    flowMinTradeUsd: 50,
    flowTriggerCount: 1,
    flowQuietEnabled: false,
    flowIdleEnabled: false,
    evaluationIntervalSeconds: 300,
    minLiquidityUsd: 0,
    minHoldSeconds: 0,
    maxOpenPositions: 5,
    maxPositionsPerWallet: 1,
    minTradeUsd: 0.5,
    maxTradeUsd: 1,
  });
  ctx.settings.update('risk', { maxDeployedUsd: 100, maxSessionLossUsd: 0, maxSessionLossPct: 0, maxCostsUsd: 0 });
  const { wallet: extra } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'Drugi' });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });
  await waitFor(() => ctx.market.tradesFresh(30));
  ctx.coordinator.manualBuy(1);
  ctx.coordinator.manualBuy(1);
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 2);
  const open = ctx.repo.listOpenPositions(session.id);
  // portfel pozycji, którą wybrałby sygnał sprzedaży (najlepszy wynik), dostaje blokadę pod callout
  const best = pickFlowExit({ positions: open, priceSol: ctx.market.snapshot!.priceSol, now: Date.now(), cfg: ctx.settings.get().trading, levelsFor: () => ({ takeProfitPct: 99, stopLossPct: 99, volatilityPct: 1, exitCostPct: 0 }) })!;
  const other = open.find((p) => p.id !== best.id)!;
  const release = ctx.queue.holdForCallout(best.walletId);
  try {
    ctx.market.trades.push({ id: 'held-1', ts: Date.now() - 500, side: 'buy', usd: 60, priceUsd: 0.0001, wallet: 'z9', own: false });
    ctx.engine.evaluate();
    const sells = ctx.queue.activeOrders(session.id).filter((o) => o.side === 'sell');
    assert.deepEqual(sells.map((o) => o.positionId), [other.id], 'sprzedaż idzie z niezablokowanego portfela');
    await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 1);
    assert.equal(ctx.repo.listOpenPositions(session.id)[0]!.id, best.id, 'pozycja pod callout zostaje do publikacji');
  } finally {
    release();
  }
  await ctx.coordinator.stop({ liquidate: true });
  await ctx.account.removeTradingWallet(extra.id);
});

test('silnik: pozycja ze sprzedażą wstrzymaną pod callout nie blokuje kupowania na innych portfelach', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', {
    ...DEFAULT_TACTICS.counterflow,
    flowMinTradeUsd: 50,
    flowTriggerCount: 1,
    flowQuietEnabled: false,
    flowIdleEnabled: false,
    evaluationIntervalSeconds: 300,
    minLiquidityUsd: 0,
    minHoldSeconds: 0,
    maxHoldSeconds: 1,
    buyCooldownSeconds: 0,
    buyCooldownMaxSeconds: 0,
    useAdaptiveStrategy: false,
    maxOpenPositions: 5,
    maxPositionsPerWallet: 1,
    minTradeUsd: 0.5,
    maxTradeUsd: 1,
  });
  ctx.settings.update('risk', { maxDeployedUsd: 100, maxSessionLossUsd: 0, maxSessionLossPct: 0, maxCostsUsd: 0 });
  const { wallet: extra } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'Drugi' });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });
  await waitFor(() => ctx.market.tradesFresh(30));
  ctx.coordinator.manualBuy(1);
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 1);
  const held = ctx.repo.listOpenPositions(session.id)[0]!;
  const release = ctx.queue.holdForCallout(held.walletId);
  try {
    await sleep(1900); // po maxHoldSeconds (z rozrzutem do 1,75 s) — wyjście trafia do kolejki, ale czeka na callout
    ctx.engine.evaluate();
    assert.ok(ctx.queue.activeOrders(session.id).some((o) => o.side === 'sell' && o.positionId === held.id), `sprzedaż czeka w kolejce (${ctx.engine.snapshot().lastSignal})`);
    // rynek sprzedaje → sygnał kupna; wcześniej każdy takt kończył się na „wyjściu” tej jednej pozycji
    ctx.market.trades.push({ id: 'held-buy-1', ts: Date.now() - 500, side: 'sell', usd: 60, priceUsd: 0.0001, wallet: 'z8', own: false });
    ctx.engine.evaluate();
    const buys = ctx.queue.activeOrders(session.id).filter((o) => o.side === 'buy');
    assert.equal(buys.length, 1, `kupno na drugim portfelu (${ctx.engine.snapshot().lastSignal})`);
    assert.notEqual(buys[0]!.walletId, held.walletId);
  } finally {
    release();
  }
  await ctx.coordinator.stop({ liquidate: true });
  await ctx.account.removeTradingWallet(extra.id);
});
