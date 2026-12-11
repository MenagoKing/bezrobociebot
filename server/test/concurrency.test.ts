import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createApp, stopServices } from '../src/app.ts';
import { useLegacySizing } from './legacySizing.ts';
import { sleep } from '../src/core/util.ts';

// Wiele portfeli naraz: sygnał wejścia powinien otworzyć pozycje na WSZYSTKICH wolnych portfelach
// w jednym cyklu oceny (wachlarz), nie tylko na jednym — i kolejka ma je wykonać równolegle, nie po kolei.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-concurrency-'));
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

/**
 * Pewny sygnał kupna: naturalny ruch symulowanego rynku bywa akurat cichy w chwili wywołania (zależnie od tego,
 * ile czasu rzeczywistego minęło) — zamiast na to liczyć, czekamy na próg bezczynności (flowIdleSeconds), który
 * deterministycznie każe otworzyć pierwszą pozycję, gdy nie ma jeszcze żadnej otwartej.
 */
async function ensureBuySignal(ctx: ReturnType<typeof createApp>, sessionId: number, flowIdleSeconds: number): Promise<void> {
  ctx.engine.evaluate();
  if (ctx.repo.listOrders({ sessionId, statuses: ['pending', 'executing'] }).length > 0) return;
  await sleep((flowIdleSeconds + 0.5) * 1000);
  ctx.engine.evaluate();
}

test('Kontra: sygnał wejścia otwiera pozycje na kilku wolnych portfelach naraz, nie jeden na cykl', async () => {
  await ctx.coordinator.init();
  ctx.account.generateWallet('solana');
  // 3 portfele w sumie (główny + 2 dodatkowe) — przy ≤3 wolnych portfelach wachlarz zawsze bierze wszystkie
  // (losowy udział przy wielu portfelach, patrz fanOutBuys, zacząłby inaczej zaburzać ten test)
  const extraIds = [
    ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'P2' }).wallet.id,
    ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'P3' }).wallet.id,
  ];

  ctx.settings.update('trading', {
    entryMode: 'counterflow',
    evaluationIntervalSeconds: 300, // bez automatycznego ticka w trakcie testu — oceniamy ręcznie jednym wywołaniem
    maxOpenPositions: 10,
    maxPositionsPerWallet: 1,
    buyCooldownSeconds: 0,
    buyCooldownMaxSeconds: 0,
    minLiquidityUsd: 0,
    tradeSizing: 'fixed',
    fixedTradeUsd: 0.3,
    flowIdleEnabled: true,
    flowIdleSeconds: 5,
  });
  ctx.settings.update('risk', {
    maxDeployedUsd: 100,
    maxDeployedPctOfEquity: 100,
    maxSessionLossUsd: 0,
    maxSessionLossPct: 0,
    maxCostsUsd: 0,
    maxTradesPerSession: 100,
    maxTradesPerHour: 100,
  });

  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });

  // sygnał wejścia (naturalny ruch rynku albo, gdy akurat cicho, próg bezczynności) — z 3 wolnymi portfelami
  // (główny + 2 dodatkowe) powinny powstać 3 zlecenia kupna naraz, nie jedno
  await ensureBuySignal(ctx, session.id, 5);

  const active = ctx.repo.listOrders({ sessionId: session.id, statuses: ['pending', 'executing'] });
  assert.equal(active.length, 3, `oczekiwano 3 zleceń kupna naraz, jest ${active.length}`);
  assert.deepEqual(
    active.map((o) => o.walletId).sort((a, b) => a - b),
    [0, ...extraIds].sort((a, b) => a - b),
  );
  assert.ok(active.every((o) => o.side === 'buy'));

  // kolejka wykonuje je równolegle (różne portfele) — wszystkie 3 pozycje otwierają się bez czekania w rzędzie;
  // start każdego zlecenia jest losowo rozłożony w czasie (patrz ENTRY_SPREAD_MS), stąd dłuższy limit czekania
  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 3, 20_000);
  const open = ctx.repo.listOpenPositions(session.id);
  assert.deepEqual(
    open.map((p) => p.walletId).sort((a, b) => a - b),
    [0, ...extraIds].sort((a, b) => a - b),
  );

  // czwarte wolne miejsce nie istnieje (tylko 3 portfele) — kolejna ocena nie otwiera nic więcej z braku wolnych portfeli
  ctx.engine.evaluate();
  await sleep(100);
  assert.equal(ctx.repo.listOpenPositions(session.id).length, 3);

  await ctx.coordinator.stop({ liquidate: true });
});

test('wachlarz zakupów zatrzymuje się na limicie kapitału, mimo wolnych portfeli (bez wyścigu limitów)', async () => {
  // limit starczy na 2 zakupy po 0.3 USD (0.6 ≤ 0.7 < 0.9) — mimo 4 wolnych portfeli powinny powstać tylko 2 zlecenia,
  // bo rezerwacja kapitału zleceń już w kolejce liczy się do limitu tak samo jak otwarte pozycje
  ctx.settings.update('risk', { maxDeployedUsd: 0.7 });

  const session = await ctx.coordinator.startSession({
    tokenAddress: 'So11111111111111111111111111111111111111112',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 10,
  });

  await ensureBuySignal(ctx, session.id, 5);

  const active = ctx.repo.listOrders({ sessionId: session.id, statuses: ['pending', 'executing'] });
  assert.equal(active.length, 2, `limit kapitału powinien ograniczyć wachlarz do 2 zleceń, jest ${active.length}`);

  await waitFor(() => ctx.repo.listOpenPositions(session.id).length === 2, 20_000);
  await ctx.coordinator.stop({ liquidate: true });
});
