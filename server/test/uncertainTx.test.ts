import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Order, Position, SessionRecord } from '../../shared/types.ts';
import { createApp, stopServices } from '../src/app.ts';
import { useLegacySizing } from './legacySizing.ts';
import { sleep } from '../src/core/util.ts';
import type { OrderQueueDeps } from '../src/engine/trading.ts';
import type { EvmClients } from '../src/evm/evmClients.ts';
import { EvmExecutor, replacementFees } from '../src/execution/evmExecutor.ts';
import { NotExecutedError, UncertainExecutionError, type ExecContext, type Executor, type Fill } from '../src/execution/executor.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-uncertain-'));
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

const fill = (valueSol: number, sig: string): Fill => ({ amount: 1000, decimals: 6, valueSol, feeSol: 0, networkFeeSol: 0.000005, rentSol: 0, priceSol: valueSol / 1000, marketPriceSol: valueSol / 1000, txSignature: sig });

function useExecutor(executor: Executor): void {
  const d = (ctx.queue as unknown as { d: OrderQueueDeps }).d;
  d.getExecutor = () => executor;
  d.reconcile = { everyMs: 40, windowMs: 400 };
  d.recheck = { everyMs: 60_000, windowMs: 3600_000 };
}

async function startSession(): Promise<SessionRecord> {
  ctx.settings.update('trading', { entryMode: 'scenario', entryScenarios: [], evaluationIntervalSeconds: 300 });
  ctx.settings.update('risk', { maxOrderRetries: 3 });
  return ctx.coordinator.startSession({ tokenAddress: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', mode: 'paper', dataSource: 'simulated', startingCapitalUsd: 20 });
}

const sellOk = async (_c: ExecContext, p: Position) => fill(p.costSol, 'SIG-SELL');

test('niepewne kupno, które sieć potwierdza jako NA PEWNO niewykonane — zamknięte bez księgowania i bez wstrzymania sesji', async () => {
  await ctx.coordinator.init();
  let settles = 0;
  useExecutor({
    mode: 'paper',
    async buy(_c, _v, hooks) {
      hooks.onSubmitted('SIG-DROP', { nonce: 7 });
      throw new UncertainExecutionError('brak potwierdzenia');
    },
    sell: sellOk,
    reconcile: async () => null,
    // pierwsze pytanie: jeszcze nie wiadomo (np. właśnie wysłano zamiennik); drugie: nonce zajęty → na pewno nie
    async settleUncertain() {
      return ++settles >= 2 ? 'dropped' : 'pending';
    },
  });
  const session = await startSession();
  const order = ctx.coordinator.manualBuy(1);
  await waitFor(() => ctx.repo.getOrder(order.id)?.status === 'failed');
  const done = ctx.repo.getOrder(order.id)!;
  assert.match(done.error ?? '', /^nie wykonane: .*na pewno się nie wykonała/);
  assert.equal(done.recheckUntil, null, 'wynik pewny — bez dalszego sprawdzania');
  assert.deepEqual(done.txMeta, { nonce: 7 }, 'nonce zapisany przy wysyłce');
  assert.equal(ctx.coordinator.activeSession()?.status, 'running', 'pewny wynik nie wymaga wstrzymania sesji');
  assert.equal(ctx.repo.listOpenPositions(session.id).length, 0);
  assert.equal(ctx.queue.uncertainOrders().length, 0);
  await ctx.coordinator.stop({ liquidate: true });
});

test('nierozstrzygnięte w oknie → „niepewne” z 24 h sprawdzania; ponowne sprawdzenie księguje transakcję wykonaną po czasie', async () => {
  let landed = false;
  useExecutor({
    mode: 'paper',
    async buy(_c, _v, hooks) {
      hooks.onSubmitted('SIG-SLOW', { nonce: 9 });
      throw new UncertainExecutionError('brak potwierdzenia');
    },
    sell: sellOk,
    reconcile: async (_c, o) => (landed ? fill(o.valueSol!, 'SIG-SLOW') : null),
    settleUncertain: async () => 'pending',
  });
  const session = await startSession();
  const order = ctx.coordinator.manualBuy(1);
  await waitFor(() => ctx.repo.getOrder(order.id)?.status === 'failed');
  const failed = ctx.repo.getOrder(order.id)!;
  assert.match(failed.error ?? '', /^niepewne: .*Niepewne transakcje/);
  assert.ok(failed.recheckUntil && failed.recheckUntil > Date.now(), 'okno ponownego sprawdzania ustawione');
  await waitFor(() => ctx.coordinator.activeSession()?.status === 'paused');

  const listed = ctx.queue.uncertainOrders();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.id, order.id);
  assert.equal(listed[0]!.reconciling, false);
  assert.equal(listed[0]!.sessionActive, true);

  // sieć wciąż nie wie — ręczne sprawdzenie nic nie zmienia
  const still = await ctx.queue.recheck(order.id);
  assert.equal(still.result, 'unknown');

  // transakcja jednak weszła (np. po kilku minutach) — runda automatycznego sprawdzania ją księguje
  landed = true;
  await ctx.queue.recheckDue();
  const booked = ctx.repo.getOrder(order.id)!;
  assert.equal(booked.status, 'filled');
  assert.equal(booked.recheckUntil, null);
  assert.equal(ctx.repo.listOpenPositions(session.id).length, 1, 'kupno wykonane po czasie ma pozycję w księdze');
  assert.equal(ctx.queue.uncertainOrders().length, 0);
  assert.equal((await ctx.queue.recheck(order.id)).result, 'filled');

  ctx.coordinator.resume();
  await ctx.coordinator.stop({ liquidate: true });
});

test('sprzedaż anulowana zamiennikiem (na pewno niewykonana) jest ponawiana; takie samo kupno — nie', async () => {
  let sells = 0;
  let buys = 0;
  useExecutor({
    mode: 'paper',
    async buy(_c, valueSol) {
      buys++;
      if (buys === 1) return fill(valueSol, 'SIG-BUY-1');
      throw new NotExecutedError('anulowana transakcją zastępczą');
    },
    async sell(_c, p) {
      sells++;
      if (sells === 1) throw new NotExecutedError('anulowana transakcją zastępczą');
      return fill(p.costSol, 'SIG-SELL-2');
    },
    reconcile: async () => null,
  });
  const session = await startSession();
  const buy = ctx.coordinator.manualBuy(1);
  await waitFor(() => ctx.repo.getOrder(buy.id)?.status === 'filled');
  const pos = ctx.repo.listOpenPositions(session.id)[0]!;
  const sell = ctx.coordinator.manualSell(pos.id);
  await waitFor(() => ctx.repo.getOrder(sell.id)?.status === 'filled', 10_000);
  assert.equal(sells, 2, 'sprzedaż ponowiona po pewnym anulowaniu');

  const buy2 = ctx.coordinator.manualBuy(1);
  await waitFor(() => ctx.repo.getOrder(buy2.id)?.status === 'failed');
  await sleep(300);
  assert.equal(buys, 2, 'kupno po anulowaniu nie jest ponawiane (sygnał nieaktualny)');
  await ctx.coordinator.stop({ liquidate: true });
});

test('restart: zlecenie w toku z dawno wysłaną transakcją bez rozstrzygnięcia → „niepewne”, nie „nie wykonane”', async () => {
  useExecutor({ mode: 'paper', buy: async () => fill(0, 'x'), sell: sellOk, reconcile: async () => null, settleUncertain: async () => 'pending' });
  const session = await startSession();
  const o = ctx.repo.createOrder({ sessionId: session.id, walletId: 0, side: 'buy', valueSol: 0.01, positionId: null, reason: 'test' });
  ctx.repo.updateOrder(o.id, { status: 'executing', txSignature: 'SIG-OLD', txMeta: { nonce: 3 } });
  ctx.db.run('UPDATE orders SET updated_at = ? WHERE id = ?', Date.now() - 3600_000, o.id); // wysłana godzinę temu
  await ctx.queue.recover();
  const after1 = ctx.repo.getOrder(o.id)!;
  assert.equal(after1.status, 'failed');
  assert.match(after1.error ?? '', /^niepewne: przerwane restartem/);
  assert.ok(after1.recheckUntil);

  const plain = ctx.repo.createOrder({ sessionId: session.id, walletId: 0, side: 'buy', valueSol: 0.01, positionId: null, reason: 'test' });
  ctx.repo.updateOrder(plain.id, { status: 'executing' }); // nic nie wysłano
  await ctx.queue.recover();
  assert.equal(ctx.repo.getOrder(plain.id)?.error, 'przerwane restartem (nie wykonane)');
  assert.equal(ctx.repo.getOrder(plain.id)?.recheckUntil, null);
  await ctx.coordinator.stop({ liquidate: true });
});

// ---------------------------------------------------------------------------------------------
// EVM: transakcja zastępcza (anulowanie) — atrapa sieci, bez prawdziwych transakcji
// ---------------------------------------------------------------------------------------------

const ROUTER = '0xB477751B76CF82d00a686A1232f5fCD772414Af3' as Hex;
const account = privateKeyToAccount('0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318');
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
const decode = (hex: string) => JSON.parse(Buffer.from(hex.slice(2), 'hex').toString()) as Record<string, string | number>;

/** Sieć-atrapa: oryginał nigdy nie dostaje potwierdzenia; `onCancel` decyduje, co się dzieje po wysłaniu zamiennika. */
function fakeChain(onCancel: (s: { latestNonce: number; receipts: Map<string, unknown> }, origHash: string) => void) {
  const state = { latestNonce: 7, receipts: new Map<string, unknown>(), sent: [] as Record<string, string | number>[], origHash: '' };
  const pub = {
    waitForTransactionReceipt: async () => {
      throw new Error('WaitForTransactionReceiptTimeoutError');
    },
    getTransactionReceipt: async ({ hash }: { hash: string }) => state.receipts.get(hash) ?? null,
    getTransactionCount: async () => state.latestNonce,
    getTransaction: async () => ({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n, gasPrice: null }),
    estimateFeesPerGas: async () => ({ maxFeePerGas: 50n, maxPriorityFeePerGas: 5n }),
    getGasPrice: async () => 40n,
  };
  const wallet = {
    prepareTransactionRequest: async (req: Record<string, unknown>) => ({ ...req, account: undefined, chain: undefined, nonce: req.nonce ?? 7, gas: 21_000n }),
    signTransaction: async (req: unknown) => `0x${Buffer.from(JSON.stringify(req, big)).toString('hex')}`,
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      const tx = decode(serializedTransaction);
      state.sent.push(tx);
      if (state.sent.length === 1) state.origHash = keccak256(serializedTransaction);
      else onCancel(state, state.origHash);
      return keccak256(serializedTransaction);
    },
  };
  const clients = { public: () => pub, wallet: () => wallet, chain: () => ({ id: 4663 }) } as unknown as EvmClients;
  const ex = new EvmExecutor({ registry: ctx.chains, clients, settings: ctx.settings, getAccount: () => account, lifiApiKey: () => null, timing: { receiptMs: 10, cancelWaitMs: 2000, pollMs: 20 } });
  return { ex, state };
}

test('opłaty zamiennika: ≥ +30% względem oryginału, nie niżej niż bieżące stawki, rosną z każdą próbą', () => {
  assert.deepEqual(replacementFees({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, { maxFeePerGas: 50n, maxPriorityFeePerGas: 5n }), { maxFeePerGas: 131n, maxPriorityFeePerGas: 14n });
  assert.deepEqual(replacementFees({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, { maxFeePerGas: 500n, maxPriorityFeePerGas: 50n }), { maxFeePerGas: 500n, maxPriorityFeePerGas: 50n });
  assert.deepEqual(replacementFees({ gasPrice: 100n }, { gasPrice: 20n }), { gasPrice: 131n });
  assert.deepEqual(replacementFees({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, { maxFeePerGas: 50n, maxPriorityFeePerGas: 5n }, 2), { maxFeePerGas: 171n, maxPriorityFeePerGas: 18n });
  assert.deepEqual(replacementFees(null, { maxFeePerGas: 50n, maxPriorityFeePerGas: 5n }), { maxFeePerGas: 100n, maxPriorityFeePerGas: 11n });
});

test('EVM: brak potwierdzenia → zamiennik z tym samym nonce (0 do siebie, wyższa opłata); wszedł zamiennik → na pewno niewykonana', async () => {
  const { ex, state } = fakeChain((s) => {
    s.latestNonce = 8; // zamiennik wszedł do bloku i zajął nonce 7
  });
  let meta: unknown = null;
  await assert.rejects(
    ex.sendTx('robinhood', account, { to: ROUTER, data: '0x1234', value: 1000n }, (_h, m) => (meta = m)),
    (err: unknown) => err instanceof NotExecutedError,
  );
  assert.deepEqual(meta, { nonce: 7 });
  assert.equal(state.sent.length, 2);
  const cancel = state.sent[1]!;
  assert.equal(cancel.nonce, 7, 'ten sam nonce co oryginał');
  assert.equal(String(cancel.to).toLowerCase(), account.address.toLowerCase(), 'do siebie');
  assert.equal(cancel.value, '0', 'bez przelewu');
  assert.equal(cancel.maxFeePerGas, '131');
  assert.equal(cancel.maxPriorityFeePerGas, '14');
});

test('EVM: po wysłaniu zamiennika do bloku wszedł jednak oryginał → zwykłe potwierdzenie (wykonanie księgowane)', async () => {
  const { ex, state } = fakeChain((s, orig) => {
    s.latestNonce = 8;
    s.receipts.set(orig, { status: 'success', transactionHash: orig, blockNumber: 10n });
  });
  const receipt = await ex.sendTx('robinhood', account, { to: ROUTER, data: '0x1234', value: 1000n });
  assert.equal(receipt.status, 'success');
  assert.equal(receipt.transactionHash, state.origHash);
});

test('EVM settleUncertain: nonce zajęty bez potwierdzenia oryginału → dropped; nonce wolny → wysyła zamiennik i czeka', async () => {
  const { ex, state } = fakeChain(() => undefined);
  const evmCtx = { token: { chain: 'robinhood', address: ROUTER }, walletId: 0 } as unknown as ExecContext;
  const order = { txSignature: '0xabc', txMeta: { nonce: 7 } } as unknown as Order;

  assert.equal(await ex.settleUncertain(evmCtx, order), 'pending');
  assert.equal(state.sent.length, 1, 'wysłano zamiennik');
  assert.equal(state.sent[0]!.nonce, 7);

  state.latestNonce = 8;
  assert.equal(await ex.settleUncertain(evmCtx, order), 'dropped');
  assert.equal(await ex.settleUncertain(evmCtx, { txSignature: '0xabc', txMeta: null } as unknown as Order), 'pending', 'bez zapisanego nonce nie zgadujemy');
});
