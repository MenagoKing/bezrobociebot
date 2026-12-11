import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createApp, stopServices } from '../src/app.ts';
import { useLegacySizing } from './legacySizing.ts';
import { sleep } from '../src/core/util.ts';
import { keypairFromSecret, parseSecretKey } from '../src/solana/keypair.ts';

// Dodatkowe portfele handlowe: limit pozycji na portfel, przypisanie pozycji/zleceń do portfela, rent per portfel.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-tw-'));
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

test('portfele handlowe: dodanie, klucz, blokada duplikatu głównego portfela', async () => {
  const main = ctx.account.generateWallet('solana').address;
  const { wallet } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'Portfel 2' });
  assert.equal(wallet.label, 'Portfel 2');
  assert.equal(wallet.enabled, true);
  assert.equal(ctx.account.getKeypair(wallet.id).address, wallet.address);
  const key = await ctx.account.revealTradingWallet(wallet.id);
  assert.equal(keypairFromSecret(parseSecretKey(key)).address, wallet.address);

  // główny portfel nie może być jednocześnie portfelem dodatkowym
  const mainKey = await ctx.account.reveal('wallet_private_key');
  assert.throws(() => ctx.account.addTradingWallet({ kind: 'solana', source: 'import', privateKey: mainKey }), /główny portfel/);
  assert.throws(() => ctx.account.addTradingWallet({ kind: 'solana', source: 'import', privateKey: key }), /już jest na liście portfeli handlowych jako „Portfel 2” \(\w{4}…\w{4}\)/);

  const slots = ctx.account.walletSlots('solana', { requireKey: true });
  assert.deepEqual(slots.map((s) => s.address), [main, wallet.address]);
  ctx.account.updateTradingWallet(wallet.id, { enabled: false });
  assert.equal(ctx.account.walletSlots('solana', { requireKey: true }).length, 1);
  ctx.account.updateTradingWallet(wallet.id, { enabled: true });
});

test('limit 1 pozycji na portfel: każda pozycja z innego portfela, sprzedaż z portfela pozycji', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', { entryScenarios: [], evaluationIntervalSeconds: 60, maxOpenPositions: 5, maxPositionsPerWallet: 1, buyCooldownSeconds: 0 });
  ctx.settings.update('risk', { maxDeployedUsd: 100, maxSessionLossUsd: 0, maxSessionLossPct: 0, maxCostsUsd: 0 });
  const extraId = ctx.account.get().tradingWallets[0]!.id;

  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });

  const first = ctx.coordinator.manualBuy(1);
  assert.equal(first.walletId, 0);
  // drugie kupno, zanim pierwsze się wykona: zlecenie w kolejce też zajmuje portfel główny
  const second = ctx.coordinator.manualBuy(1);
  assert.equal(second.walletId, extraId);
  assert.throws(() => ctx.coordinator.manualBuy(1), /limit na portfel/);

  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 2);
  const open = ctx.repo.listOpenPositions(session.id);
  assert.deepEqual(open.map((p) => p.walletId).sort((a, b) => a - b), [0, extraId]);

  // rent za konto tokena naliczany osobno dla każdego portfela
  const t = ctx.settings.get().trading;
  assert.ok(Math.abs(ctx.repo.getSession(session.id)!.rentPaidSol - 2 * t.paperAtaRentSol) < 1e-12);

  // portfela z otwartą pozycją nie można usunąć
  await assert.rejects(ctx.account.removeTradingWallet(extraId), /otwartą pozycję/);

  const onExtra = open.find((p) => p.walletId === extraId)!;
  const sell = ctx.coordinator.manualSell(onExtra.id);
  assert.equal(sell.walletId, extraId);
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 1);

  // zwolniony portfel znowu przyjmuje pozycję
  assert.equal(ctx.coordinator.manualBuy(1).walletId, extraId);
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 2);

  await ctx.coordinator.stop({ liquidate: true });

  // po zakończeniu sesji portfel można usunąć — klucz trafia do archiwum
  const address = ctx.account.get().tradingWallets[0]!.address;
  const acc = await ctx.account.removeTradingWallet(extraId);
  assert.equal(acc.tradingWallets.length, 0);
  assert.ok(acc.archivedWallets.some((a) => a.address === address));
});

test('sesja premium: handluje tylko portfelami premium, z ich kwotami i limitami; sesja zwykła — bez premium', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', { entryScenarios: [], evaluationIntervalSeconds: 60, minTradeUsd: 0.2, maxTradeUsd: 1.5, maxOpenPositions: 5, maxPositionsPerWallet: 1, buyCooldownSeconds: 0 });
  ctx.settings.update('risk', { maxDeployedUsd: 100, maxDeployedPctOfEquity: 100, maxSessionLossUsd: 0, maxSessionLossPct: 0, maxCostsUsd: 0 });
  ctx.settings.update('premium', { minTradeUsd: 25, maxTradeUsd: 60, maxOpenPositions: 1, maxPositionsPerWallet: 0, maxDeployedUsd: 500 });
  const token = 'So11111111111111111111111111111111111111112';

  // bez portfeli premium sesji premium nie da się uruchomić
  await assert.rejects(ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 200, walletTier: 'premium' }), /Brak włączonych portfeli premium/);

  const { wallet: premium } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'Premium', tier: 'premium' });
  assert.equal(premium.tier, 'premium');

  const s1 = await ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 200, walletTier: 'premium' });
  assert.equal(s1.walletTier, 'premium');
  assert.deepEqual([...ctx.coordinator.sessionWalletIds()], [premium.id], 'w sesji premium tylko portfele premium (bez głównego)');
  // kwota premium idzie na portfel premium; limit pozycji premium (1) wyczerpany
  assert.equal(ctx.coordinator.manualBuy(30).walletId, premium.id);
  assert.throws(() => ctx.coordinator.manualBuy(30), /limit otwartych pozycji premium/);
  // zwykła kwota nie ma gdzie trafić — portfeli zwykłych w tej sesji nie ma
  assert.throws(() => ctx.coordinator.manualBuy(1), /minimum premium/);
  await ctx.coordinator.stop({ liquidate: true });

  // sesja zwykła (domyślna): portfela premium nie używa
  const s2 = await ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 200 });
  assert.equal(s2.walletTier, 'standard');
  assert.equal(ctx.coordinator.sessionWalletIds().has(premium.id), false);
  assert.throws(() => ctx.coordinator.manualBuy(30), /powyżej maksimum/);
  assert.notEqual(ctx.coordinator.manualBuy(1).walletId, premium.id);
  await ctx.coordinator.stop({ liquidate: true });

  // sesja „oba”: zwykłe i premium naraz, każdy poziom ze swoimi kwotami i limitami
  const s3 = await ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 200, walletTier: 'all' });
  assert.equal(s3.walletTier, 'all');
  const ids = ctx.coordinator.sessionWalletIds();
  assert.ok(ids.has(premium.id) && ids.size > 1, 'w sesji „oba” są portfele premium i zwykłe');
  assert.equal(ctx.coordinator.manualBuy(30).walletId, premium.id, 'kwota premium → portfel premium');
  // limit pozycji premium (1) wyczerpany, a zwykłe dalej kupują (osobne limity poziomów)
  assert.throws(() => ctx.coordinator.manualBuy(30), /limit otwartych pozycji premium/);
  assert.notEqual(ctx.coordinator.manualBuy(1).walletId, premium.id, 'kwota zwykła → portfel zwykły');
  assert.equal(ctx.repo.getSession(s3.id)?.walletTier, 'all', 'poziom sesji zapisany w bazie');
  await ctx.coordinator.stop({ liquidate: true });

  ctx.account.updateTradingWallet(premium.id, { tier: 'standard' });
  assert.equal(ctx.account.get().tradingWallets.find((w) => w.id === premium.id)?.tier, 'standard');
});

test('zakup pod callout: pozycja na wskazanym portfelu; bez kwoty platformy — zwykły zakres kwot', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', { entryScenarios: [], evaluationIntervalSeconds: 60, minTradeUsd: 0.5, maxTradeUsd: 1, maxOpenPositions: 5, maxPositionsPerWallet: 1, buyCooldownSeconds: 0 });
  const { wallet: target } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'Callout' });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 50,
  });
  const order = ctx.coordinator.calloutBuy(target.id);
  assert.equal(order.walletId, target.id);
  assert.equal(order.reason, 'callout:buy');
  const usd = order.valueSol! * ctx.market.snapshot!.solUsd;
  assert.ok(usd >= 0.5 - 1e-6 && usd <= 1 + 1e-6, `kwota ${usd} poza zakresem zwykłych`);
  await waitFor(() => ctx.repo.listOpenPositions(session.id).some((p) => p.walletId === target.id));
  // limit 1 pozycji na portfel obowiązuje także zakup pod callout
  assert.throws(() => ctx.coordinator.calloutBuy(target.id), /limit na portfel/);
  // wyłączony / nieznany portfel
  assert.throws(() => ctx.coordinator.calloutBuy(999_999), /nie handluje w tej sesji/);
  await ctx.coordinator.stop({ liquidate: true });
});

test('zakup pod callout: minimum platformy ponad maks. kwotę transakcji (maks. 1 USD, pump.fun wymaga 1,20)', async () => {
  await ctx.coordinator.init();
  ctx.settings.update('trading', { entryScenarios: [], evaluationIntervalSeconds: 60, minTradeUsd: 0.5, maxTradeUsd: 1, maxOpenPositions: 5, maxPositionsPerWallet: 1, buyCooldownSeconds: 0 });
  const { wallet: target } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'Pump' });
  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 50,
  });
  assert.ok(ctx.coordinator.sessionWalletIds().has(target.id));
  const order = ctx.coordinator.calloutBuy(target.id, 1.2);
  const usd = order.valueSol! * ctx.market.snapshot!.solUsd;
  assert.ok(Math.abs(usd - 1.2) < 1e-6, `kwota ${usd} zamiast 1,20`);
  // zwykły zakup dalej trzyma maks. 1 USD
  assert.throws(() => ctx.coordinator.manualBuy(1.2), /powyżej maksimum 1 USD/);
  await waitFor(() => ctx.repo.listOpenPositions(session.id).some((p) => p.walletId === target.id));
  await ctx.coordinator.stop({ liquidate: true });
});

test('ręczny callout: portfel bez pozycji → serwer sam kupuje pod callout, publikuje z blokadą sprzedaży, potem ją zwalnia', async () => {
  const { withCalloutHold } = await import('../src/services/calloutPositionGuard.ts');
  await ctx.coordinator.init();
  ctx.settings.update('trading', { entryScenarios: [], evaluationIntervalSeconds: 60, minTradeUsd: 0.5, maxTradeUsd: 1, maxOpenPositions: 10, maxPositionsPerWallet: 1, buyCooldownSeconds: 0 });
  const token = 'So11111111111111111111111111111111111111112';
  const { wallet } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'Ręczny' });
  const session = await ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 50 });
  const deps = { repo: ctx.repo, coordinator: ctx.coordinator, queue: ctx.queue, waits: { pollMs: 50, orderMs: 8000, readyMs: 2000 } };
  const hasPos = () => ctx.repo.listOpenPositions(session.id).some((p) => p.walletId === wallet.id);
  assert.equal(hasPos(), false);

  let seen: { position: boolean; held: boolean } | null = null;
  const r = await withCalloutHold(
    deps,
    wallet.address,
    async () => {
      seen = { position: hasPos(), held: ctx.queue.isHeldForCallout(wallet.id) };
      return { status: 'ready', message: 'ok' };
    },
    { tokenAddress: token, minUsd: 1, buyUsd: 1.2 },
  );
  assert.equal(r.status, 'ready', r.message);
  assert.deepEqual(seen, { position: true, held: true }, 'publikacja z pozycją i zablokowaną sprzedażą');
  assert.equal(ctx.queue.isHeldForCallout(wallet.id), false, 'blokada zwolniona po publikacji');
  const value = ctx.coordinator.positionValueUsd(wallet.id)!;
  assert.ok(value > 1, `pozycja warta ${value} USD — pump.fun wymaga ≥ $1`);

  // portfel ma już pozycję ≥ minimum → nic nie kupuje drugi raz
  const before = ctx.repo.listOrders({ sessionId: session.id, limit: 1000 }).length;
  const again = await withCalloutHold(deps, wallet.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, minUsd: 1, buyUsd: 1.2 });
  assert.equal(again.status, 'ready');
  assert.equal(ctx.repo.listOrders({ sessionId: session.id, limit: 1000 }).length, before, 'bez drugiego zakupu');

  // inny token niż token sesji: bot go nie handluje — bez zakupu i blokady, publikacja idzie (pozycję kupuje strona platformy)
  const ordersBefore = ctx.repo.listOrders({ sessionId: session.id, limit: 1000 }).length;
  const other = await withCalloutHold(deps, wallet.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: 'Tok1111111111111111111111111111111111111111', minUsd: 1, buyUsd: 1.2 });
  assert.equal(other.status, 'ready');
  assert.equal(ctx.repo.listOrders({ sessionId: session.id, limit: 1000 }).length, ordersBefore, 'bez zakupu pod callout w innym tokenie');

  await ctx.coordinator.stop({ liquidate: true });
});

test('sesja premium: auto-callout losuje tylko konta premium; ręczny callout z konta zwykłego idzie bez zakupu bota', async () => {
  const { withCalloutHold } = await import('../src/services/calloutPositionGuard.ts');
  await ctx.coordinator.init();
  ctx.settings.update('trading', { entryScenarios: [], evaluationIntervalSeconds: 60, minTradeUsd: 0.5, maxTradeUsd: 1, maxOpenPositions: 10, maxPositionsPerWallet: 1, buyCooldownSeconds: 0 });
  ctx.settings.update('premium', { minTradeUsd: 1, maxTradeUsd: 5, maxOpenPositions: 5, maxPositionsPerWallet: 1, maxDeployedUsd: 100 });
  const token = 'So11111111111111111111111111111111111111112';
  const { wallet: std } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'PumpZwykly' });
  const { wallet: prem } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'PumpPremium2', tier: 'premium' });
  // pump.fun na Solanie: bez filtra salda (GMGN i FOMO losują tylko konta z saldem na zakup — tu portfele są puste)
  ctx.account.setWalletMeta(std.address, { source: 'pumpfun' });
  ctx.account.setWalletMeta(prem.address, { source: 'pumpfun' });

  await ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 50, walletTier: 'premium' });
  const auto = ctx.calloutAuto as unknown as { d: { walletsFor: (p: string, t: { session: unknown; chain: string }) => { id: number }[] }; target: () => { session: unknown; chain: string } };
  assert.deepEqual(auto.d.walletsFor('pumpfun', auto.target()).map((w) => w.id), [prem.id], 'auto-callout: tylko konto premium');

  const deps = { repo: ctx.repo, coordinator: ctx.coordinator, queue: ctx.queue, waits: { pollMs: 50, orderMs: 8000, readyMs: 2000 } };
  // portfel spoza sesji (zwykły w sesji premium): bot go nie handluje — nic nie kupuje ani nie blokuje, publikacja idzie
  // (pozycję w razie potrzeby kupuje strona platformy); wcześniej taki callout był odrzucany
  const ordersBefore = ctx.repo.listOrders({ limit: 1000 }).length;
  const r = await withCalloutHold(deps, std.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, minUsd: 1, buyUsd: 1.2 });
  assert.equal(r.status, 'ready');
  assert.equal(ctx.repo.listOrders({ limit: 1000 }).length, ordersBefore, 'bez zlecenia zakupu');
  await ctx.coordinator.stop({ liquidate: true });

  // sesja zwykła: odwrotnie
  await ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 50 });
  assert.deepEqual(auto.d.walletsFor('pumpfun', auto.target()).map((w) => w.id), [std.id], 'auto-callout: tylko konto zwykłe');
  await ctx.coordinator.stop({ liquidate: true });
});

test('zakup pod callout: kwota platformy („kup za”) także na portfelu premium, nie zakres premium; GMGN i brak sesji bez zakupu', async () => {
  const { withCalloutHold } = await import('../src/services/calloutPositionGuard.ts');
  await ctx.coordinator.init();
  ctx.settings.update('trading', { entryScenarios: [], evaluationIntervalSeconds: 60, minTradeUsd: 0.5, maxTradeUsd: 1, maxOpenPositions: 10, maxPositionsPerWallet: 1, buyCooldownSeconds: 0 });
  // premium handluje dużymi kwotami — pod callout ma jednak kupić tylko tyle, ile wymaga platforma
  ctx.settings.update('premium', { minTradeUsd: 25, maxTradeUsd: 60, maxOpenPositions: 5, maxPositionsPerWallet: 1, maxDeployedUsd: 500 });
  const token = 'So11111111111111111111111111111111111111112';
  const { wallet: prem } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'PumpPremium', tier: 'premium' });
  ctx.account.setWalletMeta(prem.address, { source: 'pumpfun' });
  const deps = { repo: ctx.repo, coordinator: ctx.coordinator, queue: ctx.queue, waits: { pollMs: 50, orderMs: 8000, readyMs: 4000 } };

  // bez sesji: bot nic nie kupuje — callout idzie (pump.fun / FOMO kupują same przy publikacji)
  const before = ctx.repo.listOrders({ limit: 1000 }).length;
  const offline = await withCalloutHold(deps, prem.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, minUsd: 1, buyUsd: 1.2 });
  assert.equal(offline.status, 'ready');
  assert.equal(ctx.repo.listOrders({ limit: 1000 }).length, before);

  await ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 200, walletTier: 'premium' });
  await waitFor(() => !ctx.coordinator.calloutBuyBlocker(), 8000).catch(() => undefined);

  // GMGN: bez pozycji i bez zakupu, także w sesji
  const gmgn = await withCalloutHold(deps, prem.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, needsPosition: false });
  assert.equal(gmgn.status, 'ready');
  assert.equal(ctx.repo.listOrders({ limit: 1000 }).filter((o) => o.reason === 'callout:buy' && o.walletId === prem.id).length, 0);

  // pump.fun w sesji premium: zakup pod callout za 1,20 USD (nie 25–60 USD z ustawień premium)
  const r = await withCalloutHold(deps, prem.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, minUsd: 1, buyUsd: 1.2 });
  assert.equal(r.status, 'ready', r.message);
  const buy = ctx.repo.listOrders({ limit: 1000 }).find((o) => o.reason === 'callout:buy' && o.walletId === prem.id);
  assert.ok(buy, 'zlecenie zakupu pod callout');
  const solUsd = ctx.market.snapshot!.solUsd;
  assert.ok(Math.abs(buy.valueSol! * solUsd - 1.2) < 0.05, `kwota ${buy.valueSol! * solUsd} USD`);
  await ctx.coordinator.stop({ liquidate: true });
});

test('ręczny callout ze sprzedażą po publikacji: pozycja kupiona pod callout idzie do sprzedaży, wcześniejsza zostaje', async () => {
  const { withCalloutHold } = await import('../src/services/calloutPositionGuard.ts');
  await ctx.coordinator.init();
  ctx.settings.update('trading', { entryScenarios: [], evaluationIntervalSeconds: 60, minTradeUsd: 0.5, maxTradeUsd: 1, maxOpenPositions: 10, maxPositionsPerWallet: 1, buyCooldownSeconds: 0 });
  const token = 'So11111111111111111111111111111111111111112';
  const { wallet } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'SprzedajPo' });
  const session = await ctx.coordinator.startSession({ tokenAddress: token, mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 50 });
  await waitFor(() => !ctx.coordinator.calloutBuyBlocker(), 8000).catch(() => undefined);
  const deps = { repo: ctx.repo, coordinator: ctx.coordinator, queue: ctx.queue, waits: { pollMs: 50, orderMs: 8000, readyMs: 4000 } };
  const own = () => ctx.repo.listOpenPositions(session.id).filter((p) => p.walletId === wallet.id);
  const sells = () => ctx.repo.listOrders({ sessionId: session.id, limit: 1000 }).filter((o) => o.reason === 'callout:sell' && o.walletId === wallet.id);

  // publikacja nieudana — pozycja zostaje (człowiek może dokończyć callout ręcznie)
  const partial = await withCalloutHold(deps, wallet.address, async () => ({ status: 'partial', message: 'dokończ ręcznie' }), { tokenAddress: token, minUsd: 1, buyUsd: 1.2, sellAfter: true });
  assert.equal(partial.status, 'partial');
  assert.equal(own().length, 1, 'pozycja kupiona pod callout');
  assert.equal(sells().length, 0, 'bez sprzedaży po nieudanej publikacji');

  // portfel ma już pozycję ≥ minimum: nic nie kupuje, więc po publikacji nic nie sprzedaje
  const kept = await withCalloutHold(deps, wallet.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, minUsd: 1, buyUsd: 1.2, sellAfter: true });
  assert.equal(kept.status, 'ready');
  assert.equal(sells().length, 0, 'wcześniejsza pozycja zostaje');

  // bez pozycji: zakup pod callout → publikacja → sprzedaż tej pozycji
  ctx.coordinator.calloutSell(own()[0]!.id);
  await waitFor(() => own().length === 0);
  const r = await withCalloutHold(deps, wallet.address, async () => ({ status: 'ready', message: 'Opublikowano.' }), { tokenAddress: token, minUsd: 1, buyUsd: 1.2, sellAfter: true });
  assert.equal(r.status, 'ready', r.message);
  assert.match(r.message, /^Opublikowano\. Pozycja spod calloutu poszła do sprzedaży \(zlecenie #\d+\)\.$/);
  assert.equal(ctx.queue.isHeldForCallout(wallet.id), false);
  await waitFor(() => own().length === 0);
  await ctx.coordinator.stop({ liquidate: true });
});

test('ręczny callout bez sesji: tokeny kupione przez stronę platformy sprzedane po publikacji (przyrost salda)', async () => {
  const { withCalloutHold } = await import('../src/services/calloutPositionGuard.ts');
  const token = 'Tok1111111111111111111111111111111111111111';
  const { wallet } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'StronaKupuje' });
  let balance = 500n;
  const sold: { walletId: number; token: string; chain: string; amount: bigint }[] = [];
  const platformSell = {
    balanceRaw: async () => balance,
    sell: async (walletId: number, t: string, chain: string, amount: bigint) => {
      sold.push({ walletId, token: t, chain, amount });
      balance -= amount;
      return '5igSigNaTuRe1111111111';
    },
  };
  const deps = { repo: ctx.repo, coordinator: ctx.coordinator, queue: ctx.queue, platformSell };
  assert.equal(ctx.coordinator.activeSession(), null);

  // strona kupuje przy publikacji 1200 jednostek — sprzedajemy dokładnie przyrost, wcześniejsze 500 zostaje
  const r = await withCalloutHold(
    deps,
    wallet.address,
    async () => {
      balance += 1200n;
      return { status: 'ready', message: 'Opublikowano.' };
    },
    { tokenAddress: token, minUsd: 1, buyUsd: 1.2, sellAfter: true },
  );
  assert.equal(r.status, 'ready');
  assert.deepEqual(sold, [{ walletId: wallet.id, token, chain: 'solana', amount: 1200n }]);
  assert.match(r.message, /Sprzedałem tokeny kupione pod callout/);
  assert.equal(balance, 500n);

  // strona nic nie kupiła (konto miało już pozycję) — nic nie sprzedajemy
  const none = await withCalloutHold(deps, wallet.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, sellAfter: true });
  assert.equal(none.message, 'ok');
  assert.equal(sold.length, 1);

  // nieudana publikacja: zakup strony zostaje (callout można dokończyć ręcznie)
  await withCalloutHold(
    deps,
    wallet.address,
    async () => {
      balance += 300n;
      return { status: 'partial', message: 'dokończ' };
    },
    { tokenAddress: token, sellAfter: true },
  );
  assert.equal(sold.length, 1);

  // błąd sprzedaży nie psuje wyniku publikacji — tylko dopisek
  platformSell.sell = async () => {
    throw new Error('brak płynności');
  };
  const failed = await withCalloutHold(
    deps,
    wallet.address,
    async () => {
      balance += 100n;
      return { status: 'ready', message: 'Opublikowano.' };
    },
    { tokenAddress: token, sellAfter: true },
  );
  assert.equal(failed.status, 'ready');
  assert.match(failed.message, /Nie udało się sprzedać tokenów kupionych pod callout: brak płynności — sprzedaj je ręcznie\./);
});

test('ręczny callout bez sesji: zakup strony widać na portfelu z opóźnieniem — bot czeka na saldo, a gdy go nie ma, mówi o tym', async () => {
  const { withCalloutHold } = await import('../src/services/calloutPositionGuard.ts');
  const token = 'Tok2222222222222222222222222222222222222222';
  const { wallet } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'OpoznioneSaldo' });
  let balance = 0n;
  let reads = 0;
  let arriveAfter = 3; // węzeł RPC pokazuje zakup dopiero przy 3. odczycie po publikacji
  const sold: bigint[] = [];
  const platformSell = {
    balanceRaw: async () => {
      reads++;
      return reads > arriveAfter ? balance : 0n;
    },
    sell: async (_w: number, _t: string, _c: string, amount: bigint) => {
      sold.push(amount);
      return 'SIGdelayed1111';
    },
  };
  const deps = { repo: ctx.repo, coordinator: ctx.coordinator, queue: ctx.queue, platformSell, waits: { buyWaitMs: 2000, buyPollMs: 20 } };
  const publish = async () => {
    balance = 700n;
    return { status: 'ready', message: 'Kupiłem pozycję za $12. Thesis opublikowany.', bought: true };
  };
  const r = await withCalloutHold(deps, wallet.address, publish, { tokenAddress: token, sellAfter: true });
  assert.deepEqual(sold, [700n], 'saldo dogoniło zakup — sprzedany');
  assert.match(r.message, /Sprzedałem tokeny kupione pod callout/);

  // zakup nie pojawia się wcale — komunikat zamiast cichego pominięcia
  reads = 0;
  arriveAfter = Infinity;
  const quiet = await withCalloutHold({ ...deps, waits: { buyWaitMs: 100, buyPollMs: 20 } }, wallet.address, publish, { tokenAddress: token, sellAfter: true });
  assert.equal(sold.length, 1);
  assert.match(quiet.message, /Strona kupiła pozycję, ale nie widzę jej na portfelu \(sprawdzałem 0 s\) — sprawdź saldo i sprzedaj ręcznie\./);

  // strona nic nie kupiła (konto miało pozycję) — bez czekania i bez komunikatu
  reads = 0;
  const t0 = Date.now();
  const none = await withCalloutHold(deps, wallet.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, sellAfter: true });
  assert.equal(none.message, 'ok');
  assert.ok(Date.now() - t0 < 500, 'bez czekania na saldo');
});

test('ręczny callout FOMO bez sesji: środki pod zakup przed publikacją, reszta zwracana po niej; konto z tokenem — bez przygotowania', async () => {
  const { withCalloutHold } = await import('../src/services/calloutPositionGuard.ts');
  const token = 'Tok3333333333333333333333333333333333333333';
  const { wallet } = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'FomoCash' });
  let balance = 0n;
  const events: string[] = [];
  const platformSell = {
    balanceRaw: async () => balance,
    sell: async () => (events.push('sprzedaż'), 'SIGcash1111'),
  };
  const deps = { repo: ctx.repo, coordinator: ctx.coordinator, queue: ctx.queue, platformSell, waits: { buyWaitMs: 200, buyPollMs: 20 } };
  const fundPlatformBuy = async () => (events.push('przygotowanie'), { note: ' [USDC]', restore: async () => (events.push('zwrot'), ' [reszta]') });
  const publish = async () => {
    events.push('publikacja');
    balance += 500n;
    return { status: 'ready', message: 'Opublikowano.', bought: true };
  };
  const r = await withCalloutHold(deps, wallet.address, publish, { tokenAddress: token, sellAfter: true, fundPlatformBuy });
  assert.deepEqual(events, ['przygotowanie', 'publikacja', 'sprzedaż', 'zwrot']);
  assert.match(r.message, /^Opublikowano\. \[USDC\] Sprzedałem tokeny kupione pod callout \(SIGcash111…\)\. \[reszta\]$/);

  // konto ma już token (500 po poprzednim) — FOMO nic nie kupi, więc bez zamiany
  events.length = 0;
  await withCalloutHold(deps, wallet.address, async () => ({ status: 'ready', message: 'ok' }), { tokenAddress: token, sellAfter: true, fundPlatformBuy });
  assert.deepEqual(events, []);

  // callout do dokończenia ręcznie — USDC zostaje na zakup
  balance = 0n;
  events.length = 0;
  const partial = await withCalloutHold(deps, wallet.address, async () => ({ status: 'partial', message: 'dokończ' }), { tokenAddress: token, sellAfter: true, fundPlatformBuy });
  assert.deepEqual(events, ['przygotowanie']);
  assert.match(partial.message, /USDC zostaje na koncie do dokończenia calloutu\./);
});
