import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Position, SessionRecord, TokenInfo, TradingWallet } from '../../shared/types.ts';
import { NoTokensError, PriceImpactError, type ExecContext, type Executor, type Fill } from '../src/execution/executor.ts';
import { RetryableError } from '../src/core/util.ts';
import { HoldersService, type HoldersDeps } from '../src/services/holders.ts';

const token = { address: 'MINT', chain: 'solana', symbol: 'TKN', nativeSymbol: 'SOL', priceUsd: 0.002, priceSol: 0.00001 } as TokenInfo; // SOL = $200
const session = { id: 7, mode: 'live', chain: 'solana' } as SessionRecord;
const wallet = (id: number): TradingWallet => ({ id, kind: 'solana', label: `Holder ${String(id).padStart(3, '0')}`, address: `ADDR${id}`, enabled: false, createdAt: 0 });
const fill = (sig: string, valueSol = 0.05): Fill => ({ amount: 1000, decimals: 6, valueSol, feeSol: 0, networkFeeSol: 0.000005, rentSol: 0, priceSol: 0.00005, marketPriceSol: 0.00005, txSignature: sig });

type Over = Partial<HoldersDeps> & {
  buy?: (walletId: number, valueSol: number) => Promise<Fill>;
  sell?: (walletId: number, position: Position) => Promise<Fill>;
};

function setup(over: Over = {}) {
  const bought: [number, number][] = [];
  const sold: [number, number][] = [];
  let saved: string | null = null;
  const executor = {
    mode: 'live',
    buy: async (ctx: ExecContext, valueSol: number) => {
      bought.push([ctx.walletId, valueSol]);
      return over.buy ? over.buy(ctx.walletId, valueSol) : fill(`SIG${ctx.walletId}`);
    },
    sell: async (ctx: ExecContext, position: Position, isLast: boolean) => {
      assert.equal(isLast, true, 'holder sprzedaje całą pozycję');
      sold.push([ctx.walletId, position.amount]);
      return over.sell ? over.sell(ctx.walletId, position) : fill(`SELL${ctx.walletId}`, 0.045);
    },
  } as unknown as Executor;
  const deps: HoldersDeps = {
    activeSession: () => session,
    getSession: () => session,
    sessionToken: () => token,
    getExecutor: () => executor,
    isSolana: (c) => c === 'solana',
    holderWallets: () => [1, 2, 3, 4, 5].map(wallet),
    nativeBalance: () => 1,
    gasReserve: () => 0.01,
    nativeUsd: async () => 200,
    walletBusy: () => false,
    refreshBalances: async () => undefined,
    recordError: () => undefined,
    loadState: () => saved,
    saveState: (j) => {
      saved = j;
    },
    holdMs: 150,
    retryMs: 5,
    resumeDelayMs: 10,
    ...over,
  };
  return { svc: new HoldersService(deps), deps, bought, sold, saved: () => saved };
}

async function finished(svc: HoldersService) {
  for (let i = 0; i < 400 && svc.status()?.running; i++) await new Promise((r) => setTimeout(r, 25));
  await svc.idle();
  return svc.status()!;
}

async function boughtAll(svc: HoldersService) {
  for (let i = 0; i < 400 && svc.status()!.phase === 'buying'; i++) await new Promise((r) => setTimeout(r, 25));
}

test('holders: start kupuje z pierwszych N portfeli po suma/N, a zamknięcie sprzedaje wszystko', async () => {
  const { svc, bought, sold } = setup({ holdMs: 60_000 });
  const r = await svc.start({ count: 3, sumUsd: 30 });
  assert.equal(r.perWalletUsd, 10);
  assert.ok(Math.abs(r.perWalletNative - 0.05) < 1e-12, '10 USD przy SOL = $200');
  assert.equal(r.closeAt - r.startedAt, 60_000);
  await boughtAll(svc);
  const holding = svc.status()!;
  assert.equal(holding.phase, 'holding', 'po zakupach pozycje czekają na termin');
  assert.equal(holding.opened, 3);
  assert.equal(sold.length, 0, 'przed terminem nic nie jest sprzedawane');
  assert.deepEqual(bought.map(([id]) => id).sort(), [1, 2, 3]);
  svc.closeNow();
  const done = await finished(svc);
  assert.equal(done.phase, 'done');
  assert.equal(done.closed, 3);
  assert.deepEqual(sold.sort(), [[1, 1000], [2, 1000], [3, 1000]]);
  assert.ok(Math.abs(done.proceedsNative - 0.135) < 1e-12);
  assert.ok(done.items.every((i) => i.close === 'closed' && i.sellTx === `SELL${i.walletId}`));
});

test('holders: termin zamknięcia przerywa zakupy — sprzedaje tylko to, co kupione', async () => {
  const { svc, sold } = setup({
    holdMs: 150,
    maxInFlight: 2, // zakupy dłuższe niż okno — część nie zdąży
    holderWallets: () => Array.from({ length: 30 }, (_, i) => wallet(i + 1)),
    buy: async (id) => {
      await new Promise((r) => setTimeout(r, 40));
      return fill(`SIG${id}`);
    },
  });
  await svc.start({ count: 30, sumUsd: 300 });
  const r = await finished(svc);
  assert.ok(r.opened > 0 && r.opened < 30, `część kupiona przed terminem (${r.opened})`);
  assert.equal(r.closed, r.opened);
  assert.equal(sold.length, r.opened);
  assert.equal(r.items.filter((i) => i.status === 'stopped').length, 30 - r.opened);
});

test('holders: za mało portfeli, brak sesji i brak sumy — odmowa przed jakimkolwiek zakupem', async () => {
  const { svc, bought } = setup();
  await assert.rejects(svc.start({ count: 6, sumUsd: 30 }), /Za mało portfeli: wybrano 6.*jest 5/);
  await assert.rejects(setup({ activeSession: () => null }).svc.start({ count: 1, sumUsd: 5 }), /Brak aktywnej sesji/);
  await assert.rejects(svc.start({ count: 2, sumUsd: 0 }), /Suma/);
  assert.equal(bought.length, 0);
});

test('holders: bez środków pominięty, błędy zakupu i sprzedaży osobno, brak tokenów = pusta pozycja', async () => {
  let failsLeft = 2;
  const { svc, sold } = setup({
    holdMs: 60_000,
    nativeBalance: (_c, id) => (id === 2 ? 0.02 : 1), // 0,05 + rezerwa 0,01 > 0,02
    buy: async (id) => {
      if (id === 3) throw new Error('RPC padł');
      if (id === 4) throw new PriceImpactError('wpływ na cenę');
      return fill(`SIG${id}`);
    },
    sell: async (id) => {
      if (id === 5 && failsLeft-- > 0) throw new Error('chwilowy błąd');
      if (id === 1) throw new NoTokensError('Brak tokenów');
      return fill(`SELL${id}`, 0.04);
    },
  });
  await svc.start({ count: 5, sumUsd: 50 });
  await boughtAll(svc);
  svc.closeNow();
  const r = await finished(svc);
  assert.equal(r.opened, 2);
  assert.equal(r.failed, 1);
  assert.equal(r.skipped, 2);
  assert.match(r.items.find((i) => i.walletId === 2)!.error!, /brak środków/);
  assert.equal(r.items.find((i) => i.walletId === 1)!.close, 'empty');
  assert.equal(r.items.find((i) => i.walletId === 5)!.close, 'closed', 'sprzedaż ponowiona po błędzie');
  assert.equal(sold.filter(([id]) => id === 5).length, 3);
  assert.equal(r.closed, 2);
  assert.equal(r.closeFailed, 0);
});

test('holders: Stop wstrzymuje zakupy, a kupione pozycje i tak zamykają się w terminie', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { svc, sold } = setup({
    holdMs: 200,
    holderWallets: () => Array.from({ length: 20 }, (_, i) => wallet(i + 1)),
    buy: async (id) => {
      await gate;
      return fill(`SIG${id}`);
    },
  });
  await svc.start({ count: 20, sumUsd: 200 });
  await assert.rejects(svc.start({ count: 1, sumUsd: 5 }), /trwa/);
  svc.stop();
  release();
  const r = await finished(svc);
  assert.ok(r.opened >= 1 && r.opened <= 3, `w toku były najwyżej 3 zakupy (${r.opened})`);
  assert.equal(sold.length, r.opened);
  assert.equal(r.items.filter((i) => i.status === 'stopped').length, 20 - r.opened);
});

test('holders: restart serwera z otwartymi pozycjami — zamknięcie wznawia się samo', async () => {
  const { svc, saved, deps } = setup({ holdMs: 60_000 });
  await svc.start({ count: 2, sumUsd: 20 });
  await boughtAll(svc);
  svc.shutdown(); // proces kończy się przed terminem
  const sold: number[] = [];
  const executor = { sell: async (ctx: ExecContext) => (sold.push(ctx.walletId), fill(`SELL${ctx.walletId}`)) } as unknown as Executor;
  const after = new HoldersService({ ...deps, loadState: saved, getExecutor: () => executor, now: () => Date.now() + 60_000 });
  assert.equal(after.status()?.running, true);
  const r = await finished(after);
  assert.equal(r.closed, 2);
  assert.deepEqual(sold.sort(), [1, 2]);
});

test('holders: 200 portfeli — otwarcie i zamknięcie w krótkim oknie (~10 s), nie szybciej niż 20 wymian/s', async () => {
  const buys: number[] = [];
  const sells: number[] = [];
  const t0 = Date.now();
  const { svc } = setup({
    holdMs: 60_000,
    holderWallets: () => Array.from({ length: 200 }, (_, i) => wallet(i + 1)),
    buy: async (id) => {
      buys.push(Date.now() - t0);
      await new Promise((r) => setTimeout(r, 300)); // potwierdzenie — wiele zakupów w locie naraz
      return fill(`SIG${id}`);
    },
    sell: async (id) => {
      sells.push(Date.now());
      await new Promise((r) => setTimeout(r, 300));
      return fill(`SELL${id}`);
    },
  });
  await svc.start({ count: 200, sumUsd: 2000 });
  await boughtAll(svc);
  const r = svc.status()!;
  assert.equal(r.opened, 200);
  const openSpan = Math.max(...buys) - Math.min(...buys);
  assert.ok(openSpan >= 8000 && openSpan <= 11_500, `otwarcie w ~10 s (${openSpan} ms)`);
  // w żadnej sekundzie więcej niż ~20 startów (≈ 40 zapytań/s do Jupitera)
  const perSec = new Map<number, number>();
  for (const t of buys) perSec.set(Math.floor(t / 1000), (perSec.get(Math.floor(t / 1000)) ?? 0) + 1);
  assert.ok(Math.max(...perSec.values()) <= 26, `najwięcej startów w sekundzie: ${Math.max(...perSec.values())}`);
  svc.closeNow();
  const done = await finished(svc);
  assert.equal(done.closed, 200);
  const closeSpan = Math.max(...sells) - Math.min(...sells);
  assert.ok(closeSpan <= 11_500, `zamknięcie w ~10 s (${closeSpan} ms)`);
});

test('holders: limit zapytań (429) przed wysłaniem — ponowienie zamiast błędu; po wysłaniu bez ponowień', async () => {
  const calls = new Map<number, number>();
  const { svc } = setup({
    holdMs: 60_000,
    buy: async (id) => {
      const n = (calls.get(id) ?? 0) + 1;
      calls.set(id, n);
      if (id === 1 && n <= 2) throw new RetryableError('HTTP 429 z api.jup.ag');
      if (id === 2) throw new RetryableError('HTTP 429 z api.jup.ag'); // za każdym razem — w końcu błąd
      return fill(`SIG${id}`);
    },
  });
  await svc.start({ count: 3, sumUsd: 30 });
  await boughtAll(svc);
  const r = svc.status()!;
  assert.equal(r.items.find((i) => i.walletId === 1)!.status, 'opened');
  assert.equal(calls.get(1), 3);
  assert.equal(r.items.find((i) => i.walletId === 2)!.status, 'failed');
  assert.equal(calls.get(2), 6, 'najwyżej 6 prób');
  svc.closeNow();
  await finished(svc);
});
