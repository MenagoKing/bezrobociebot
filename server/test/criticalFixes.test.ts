import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Position, SessionRecord } from '../../shared/types.ts';
import { createApp, stopServices } from '../src/app.ts';
import { useLegacySizing } from './legacySizing.ts';
import { DEFAULT_SETTINGS } from '../src/config/schema.ts';
import type { SettingsService } from '../src/config/settingsService.ts';
import { acquireInstanceLock } from '../src/core/instanceLock.ts';
import { RetryableError, sleep } from '../src/core/util.ts';
import type { OrderQueueDeps } from '../src/engine/trading.ts';
import { UncertainExecutionError, type Executor, type Fill } from '../src/execution/executor.ts';
import { JupiterExecutor } from '../src/execution/jupiterExecutor.ts';
import { generateSolanaSecret, keypairFromSecret } from '../src/solana/keypair.ts';
import type { ParsedTransaction, SolanaRpc } from '../src/solana/rpc.ts';
import { inspectTransaction } from '../src/solana/transaction.ts';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, buildCloseAccountsTx } from '../src/solana/tokenAccounts.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-critical-'));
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
    await sleep(25);
  }
  throw new Error('timeout');
}

const newKeypair = () => keypairFromSecret(generateSolanaSecret());

function fakeFill(valueSol: number, sig: string): Fill {
  return { amount: 1000, decimals: 6, valueSol, feeSol: 0, networkFeeSol: 0.000005, rentSol: 0, priceSol: valueSol / 1000, marketPriceSol: valueSol / 1000, txSignature: sig };
}

/** Podmienia wykonawcę kolejki na atrapę (i przyspiesza uzgadnianie) — bez sieci i bez prawdziwych transakcji. */
function useExecutor(executor: Executor, reconcile = { everyMs: 40, windowMs: 400 }): void {
  const d = (ctx.queue as unknown as { d: OrderQueueDeps }).d;
  d.getExecutor = () => executor;
  d.reconcile = reconcile;
}

async function startPaperSession(): Promise<SessionRecord> {
  ctx.settings.update('trading', { entryMode: 'scenario', entryScenarios: [], evaluationIntervalSeconds: 300 });
  return ctx.coordinator.startSession({
    tokenAddress: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr',
    mode: 'paper',
    dataSource: 'simulated',
    startingCapitalUsd: 20,
  });
}

test('niepewne kupno (wysłane, bez potwierdzenia) nie jest skreślane ani ponawiane — po uzgodnieniu trafia do księgi', async () => {
  await ctx.coordinator.init();
  let buys = 0;
  let checks = 0;
  useExecutor({
    mode: 'paper',
    async buy(_c, valueSol, hooks) {
      buys++;
      hooks.onSubmitted('SIG-LATE');
      throw new UncertainExecutionError('Brak potwierdzenia transakcji SIG-LATE w 90 s');
    },
    async sell(_c, position: Position) {
      return fakeFill(position.costSol, 'SIG-SELL');
    },
    // sieć „widzi” transakcję dopiero przy trzecim pytaniu (opóźniony węzeł RPC)
    async reconcile(_c, order) {
      checks++;
      return checks >= 3 ? fakeFill(order.valueSol!, 'SIG-LATE') : null;
    },
  });
  const session = await startPaperSession();
  const order = ctx.coordinator.manualBuy(1);

  await waitFor(() => ctx.queue.isReconciling(session.id, order.walletId));
  assert.equal(ctx.repo.getOrder(order.id)?.status, 'executing', 'w trakcie uzgadniania zlecenie zostaje w toku (blokuje portfel)');
  assert.match(ctx.repo.getOrder(order.id)?.error ?? '', /niepewny/);

  await waitFor(() => ctx.repo.getOrder(order.id)?.status === 'filled');
  assert.equal(buys, 1, 'transakcja o niepewnym wyniku nie może zostać wysłana drugi raz');
  const open = ctx.repo.listOpenPositions(session.id);
  assert.equal(open.length, 1, 'kupno potwierdzone po czasie musi mieć pozycję (inaczej tokeny zostałyby bez opieki)');
  assert.equal(ctx.queue.isReconciling(session.id, order.walletId), false);

  await ctx.coordinator.stop({ liquidate: true });
  assert.equal(ctx.repo.listOpenPositions(session.id).length, 0);
});

test('niepewne kupno, którego sieć nie zna do końca okna — nieudane i sesja wstrzymana do decyzji człowieka', async () => {
  let buys = 0;
  useExecutor({
    mode: 'paper',
    async buy(_c, _v, hooks) {
      buys++;
      hooks.onSubmitted('SIG-LOST');
      throw new UncertainExecutionError('Brak potwierdzenia transakcji SIG-LOST w 90 s');
    },
    async sell(_c, position: Position) {
      return fakeFill(position.costSol, 'SIG-SELL');
    },
    async reconcile() {
      return null;
    },
  });
  const session = await startPaperSession();
  const order = ctx.coordinator.manualBuy(1);

  await waitFor(() => ctx.repo.getOrder(order.id)?.status === 'failed');
  assert.equal(buys, 1);
  assert.match(ctx.repo.getOrder(order.id)?.error ?? '', /^niepewne: transakcja SIG-LOST/);
  await waitFor(() => ctx.coordinator.activeSession()?.status === 'paused');
  assert.equal(ctx.repo.listOpenPositions(session.id).length, 0);
  await ctx.coordinator.stop({ liquidate: true });
});

test('nieznane saldo (live) blokuje zakupy i nie udaje, że sesja jest na zero', () => {
  const session = ctx.repo.getSession(1)!;
  const live: SessionRecord = { ...session, mode: 'live', status: 'running' };
  const unknown = ctx.stats.compute(live, { balanceSol: null, priceSol: 1, solUsd: 100 });
  assert.equal(unknown.balanceKnown, false);
  assert.equal(ctx.stats.compute(live, { balanceSol: 0.5, priceSol: 1, solUsd: 100 }).balanceKnown, true);
  assert.equal(ctx.stats.compute({ ...session, mode: 'paper' }, { balanceSol: null }).balanceKnown, true);

  const r = ctx.risk.checkBuy({ session: live, usd: 1, solUsd: 100, stats: unknown, openPositions: [], manual: false, walletId: 0, balanceSol: 1 });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /saldo portfeli nieznane/);
});

test('transakcja zamknięcia kont tokena: poprawny układ, jedyny podpis właściciela, instrukcja CloseAccount', () => {
  const owner = newKeypair();
  const a1 = newKeypair().address;
  const a2 = newKeypair().address;
  const blockhash = newKeypair().address;
  const { base64, signature } = buildCloseAccountsTx({
    owner,
    accounts: [
      { address: a1, programId: TOKEN_PROGRAM_ID },
      { address: a2, programId: TOKEN_2022_PROGRAM_ID },
    ],
    recentBlockhash: blockhash,
  });
  const tx = new Uint8Array(Buffer.from(base64, 'base64'));
  const info = inspectTransaction(tx);
  assert.equal(info.version, 'legacy');
  assert.equal(info.numSignatures, 1);
  assert.equal(info.numRequiredSignatures, 1);
  assert.deepEqual(info.staticAccountKeys, [owner.address, a1, a2, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]);
  const msg = tx.subarray(info.messageOffset);
  assert.deepEqual([...msg.subarray(0, 3)], [1, 0, 2], 'nagłówek: 1 podpis, programy tylko do odczytu');
  // 2 instrukcje, każda: [indeks programu, 3 konta: konto / odbiorca rentu = właściciel / właściciel, 1 bajt danych: 9]
  assert.deepEqual([...msg.subarray(msg.length - 15)], [2, 3, 3, 1, 0, 0, 1, 9, 4, 3, 2, 0, 0, 1, 9]);
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(owner.publicKey)]);
  const ok = verify(null, msg, createPublicKey({ key: spki, format: 'der', type: 'spki' }), tx.subarray(1, 65));
  assert.ok(ok, 'podpis właściciela musi być ważny');
  assert.ok(signature.length > 80);

  assert.throws(() => buildCloseAccountsTx({ owner, accounts: [{ address: a1, programId: owner.address }], recentBlockhash: blockhash }), /programu tokenów/);
});

test('blokada instancji: druga kopia przy żywym właścicielu nie startuje, blokada martwego procesu jest przejmowana', () => {
  const file = path.join(dir, 'soldesk.lock');
  const release = acquireInstanceLock(file);
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  release();
  assert.equal(fs.existsSync(file), false);

  fs.writeFileSync(file, String(process.ppid)); // proces nadrzędny (runner testów) żyje
  assert.throws(() => acquireInstanceLock(file), /już działa/);

  fs.writeFileSync(file, '999999'); // nieistniejący PID — pozostałość po awarii
  const release2 = acquireInstanceLock(file);
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  release2();
});

test('Jupiter: błąd RPC przy sprawdzaniu podpisu nie jest „wygaśnięciem” — brak drugiego kupna', async () => {
  const kp = newKeypair();
  const mint = newKeypair().address;
  const ata = newKeypair().address;
  const unsigned = buildCloseAccountsTx({ owner: kp, accounts: [{ address: ata, programId: TOKEN_PROGRAM_ID }], recentBlockhash: newKeypair().address }).base64;
  let swaps = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    // baza to …/swap/v1, więc wycena to …/swap/v1/quote?…, a transakcja to …/swap/v1/swap
    const isSwap = new URL(String(url)).pathname.endsWith('/swap');
    if (isSwap) swaps++;
    const body = isSwap ? { swapTransaction: unsigned, lastValidBlockHeight: 100 } : { outAmount: '1000000' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  let statusCalls = 0;
  const lamportsSpent = 100_000_000 + 5000 + 2_039_280;
  const parsed: ParsedTransaction = {
    slot: 1,
    blockTime: null,
    meta: {
      err: null,
      fee: 5000,
      preBalances: [1_000_000_000, 0],
      postBalances: [1_000_000_000 - lamportsSpent, 2_039_280],
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint, owner: kp.address, uiTokenAmount: { amount: '1000000', decimals: 6, uiAmount: 1 } }],
    },
    transaction: { message: { accountKeys: [kp.address, ata] } },
  };
  const rpc = {
    sendTransaction: async () => 'ok',
    // dwa razy HTTP 429, potem potwierdzenie — a blok jest już DAWNO za lastValidBlockHeight
    getSignatureStatuses: async () => {
      statusCalls++;
      if (statusCalls <= 2) throw new RetryableError('RPC getSignatureStatuses: HTTP 429');
      return [{ confirmationStatus: 'confirmed', err: null }];
    },
    getBlockHeight: async () => 1000,
    getTransaction: async () => parsed,
  } as unknown as SolanaRpc;
  const settings = { get: () => DEFAULT_SETTINGS } as unknown as SettingsService;
  try {
    const ex = new JupiterExecutor(rpc, settings, () => kp);
    const session = ctx.repo.getSession(1)!;
    const token = { ...ctx.repo.getSessionToken(1)!, address: mint };
    const fill = await ex.buy({ session, token, walletId: 0, firstBuyOnWallet: true }, 0.1, { onSubmitted: () => undefined });
    assert.equal(swaps, 1, 'tylko jedna transakcja swap');
    assert.ok(Math.abs(fill.valueSol - 0.1) < 1e-9);
    assert.ok(Math.abs(fill.rentSol - 0.00203928) < 1e-9);
    assert.equal(fill.amount, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('kapitał sesji live: portfel dołączający w trakcie podnosi kapitał startowy o swoje saldo, odchodzący — obniża', () => {
  const base = ctx.repo.getSession(1)!;
  const live: SessionRecord = { ...base, mode: 'live', status: 'running', endedAt: null };
  const c = ctx.coordinator as unknown as {
    walletBalances: (s: SessionRecord) => { id: number; balanceSol: number | null }[];
    trackCapitalWallets: (s: SessionRecord) => SessionRecord;
    capitalWallets: unknown;
  };
  const orig = c.walletBalances;
  let wallets: { id: number; balanceSol: number | null }[] = [
    { id: 1, balanceSol: 0.5 },
    { id: 2, balanceSol: 0.3 },
  ];
  c.walletBalances = () => wallets;
  try {
    ctx.repo.setMeta('session.capitalWallets', '{}');
    c.capitalWallets = null;
    const start = base.startCapitalSol;
    // pierwszy odczyt: stan wyjściowy, bez korekty
    assert.equal(c.trackCapitalWallets(live).startCapitalSol, start);
    // zmiana salda istniejącego portfela (handel) — bez korekty
    wallets = [{ id: 1, balanceSol: 0.4 }, { id: 2, balanceSol: 0.3 }];
    assert.equal(c.trackCapitalWallets(live).startCapitalSol, start);
    // dołącza portfel z 1,5 SOL (np. zmiana poziomu premium → zwykły); nowy bez odczytu salda czeka
    wallets = [...wallets, { id: 3, balanceSol: 1.5 }, { id: 4, balanceSol: null }];
    const joined = c.trackCapitalWallets(live);
    assert.ok(Math.abs(joined.startCapitalSol - (start + 1.5)) < 1e-9);
    // restart: zbiór portfeli z meta — te same portfele nie są liczone drugi raz
    c.capitalWallets = null;
    assert.ok(Math.abs(c.trackCapitalWallets({ ...live, startCapitalSol: joined.startCapitalSol, startCapitalUsd: joined.startCapitalUsd }).startCapitalSol - joined.startCapitalSol) < 1e-9);
    // portfel 2 odchodzi (0,3 SOL)
    wallets = [{ id: 1, balanceSol: 0.4 }, { id: 3, balanceSol: 1.5 }, { id: 4, balanceSol: null }];
    const left = c.trackCapitalWallets({ ...live, startCapitalSol: joined.startCapitalSol, startCapitalUsd: joined.startCapitalUsd });
    assert.ok(Math.abs(left.startCapitalSol - (start + 1.2)) < 1e-9);
  } finally {
    c.walletBalances = orig;
    c.capitalWallets = null;
    ctx.repo.setMeta('session.capitalWallets', '{}');
    ctx.repo.updateSession(base.id, { startCapitalSol: base.startCapitalSol, startCapitalUsd: base.startCapitalUsd });
  }
});

test('transakcja zapisuje pomiar wycena → wykonanie i statystyki sesji go podsumowują', () => {
  const session = ctx.repo.getSession(1)!;
  const exec = { dex: 'Pump.fun Amm', quoteIn: '10000000', quoteOut: '1000000', actualOut: '970000', slipPct: 3, feeSol: 0.000025, impactPct: 0.01, slippageBps: 1000, quoteToFillMs: 1500 };
  const pos = ctx.repo.createPosition({ sessionId: session.id, walletId: 0, openedAt: Date.now(), amount: 1, decimals: 6, entryPriceSol: 1, entryPriceUsd: 1, costSol: 1, peakPriceSol: 1, feesSol: 0 });
  const t = ctx.repo.insertTrade({
    sessionId: session.id, positionId: pos.id, side: 'buy', ts: Date.now(), priceSol: 1e-8, priceUsd: 1e-6, amount: 970000, valueSol: 0.01, valueUsd: 1,
    feeSol: 0, networkFeeSol: 0.00001, solUsd: 100, txSignature: 'SIG-EXEC', mode: 'live', reason: 'test', exec,
  });
  assert.deepEqual(t.exec, exec);
  const plain = ctx.repo.insertTrade({ ...t, txSignature: 'SIG-PLAIN', exec: undefined });
  assert.equal(plain.exec, null);
  const st = ctx.stats.compute(session, { priceSol: 1e-8, solUsd: 100 });
  assert.ok(st.execution!.measured >= 1);
  // wydane na zakupy i uzyskane ze sprzedaży składają się na wolumen
  assert.ok(st.buyVolume!.sol >= 0.02 - 1e-12);
  assert.ok(Math.abs(st.buyVolume!.sol + st.sellVolume!.sol - st.totalVolume.sol) < 1e-12);
  ctx.repo.db.run("DELETE FROM trades WHERE tx_signature IN ('SIG-EXEC', 'SIG-PLAIN')");
  ctx.repo.db.run('DELETE FROM positions WHERE id = ?', pos.id);
});

test('pozycja, której sprzedaż się nie udaje, dostaje przerwę i nie zatrzymuje silnika (sesja 65: 163 próby w 14 min)', async () => {
  const { SELL_RETRY_BASE_MS } = await import('../src/engine/trading.ts');
  let sells = 0;
  let failSells = true;
  useExecutor({
    mode: 'paper',
    async buy(_c, valueSol) {
      return fakeFill(valueSol, 'SIG-BUY');
    },
    async sell(_c, position: Position) {
      sells++;
      if (failSells) throw new Error('RPC sendTransaction: Transaction simulation failed: Error processing Instruction 2: custom program error: 0x1');
      return fakeFill(position.costSol, 'SIG-SELL');
    },
    async reconcile() {
      return null;
    },
  });
  const session = await startPaperSession();
  const buy = ctx.coordinator.manualBuy(1);
  await waitFor(() => ctx.repo.getOrder(buy.id)?.status === 'filled');
  const pos = ctx.repo.listOpenPositions(session.id)[0]!;
  assert.equal(ctx.queue.sellRetryAt(pos.id), 0, 'bez nieudanych sprzedaży — bez przerwy');

  const t0 = Date.now();
  const first = ctx.coordinator.manualSell(pos.id);
  await waitFor(() => ctx.repo.getOrder(first.id)?.status === 'failed');
  const wait1 = ctx.queue.sellRetryAt(pos.id) - t0;
  assert.ok(wait1 >= SELL_RETRY_BASE_MS - 50 && wait1 <= SELL_RETRY_BASE_MS + 2000, `przerwa po 1. porażce: ${wait1} ms`);
  // silnik nie wystawia tej pozycji do sprzedaży w czasie przerwy — takt z wyjściem nie blokuje innych transakcji
  const engine = ctx.engine as unknown as { pendingSellIds: (sid: number) => Set<number> };
  assert.ok(engine.pendingSellIds(session.id).has(pos.id), 'pozycja w przerwie traktowana jak ta ze sprzedażą w toku');

  const second = ctx.coordinator.manualSell(pos.id);
  await waitFor(() => ctx.repo.getOrder(second.id)?.status === 'failed');
  const wait2 = ctx.queue.sellRetryAt(pos.id) - Date.now();
  assert.ok(wait2 > SELL_RETRY_BASE_MS, `kolejna porażka — dłuższa przerwa (${wait2} ms)`);

  // ręczna sprzedaż działa mimo przerwy i po sukcesie przerwa znika
  failSells = false;
  const ok = ctx.coordinator.manualSell(pos.id);
  await waitFor(() => ctx.repo.getOrder(ok.id)?.status === 'filled');
  assert.equal(ctx.queue.sellRetryAt(pos.id), 0);
  assert.equal(sells, 3);
  await ctx.coordinator.stop({ liquidate: true });
});
