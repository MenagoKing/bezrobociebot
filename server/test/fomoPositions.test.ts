import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FomoPositionBook, type FomoManagedCfg } from '../src/services/fomoPositions.ts';

const TOKEN = '0xToken';
function setup(over: Partial<FomoManagedCfg> = {}) {
  let now = 1_000_000;
  let price: number | null = 1;
  const meta = new Map<string, string>();
  const balances = new Map<number, bigint>();
  const sold: number[] = [];
  const cfg: FomoManagedCfg = { holdMinMinutes: 20, holdMaxMinutes: 20, stopLossPct: 20, trailingPct: 20, exitGapMinSec: 30, exitGapMaxSec: 30, ...over };
  let current: { chain: string; tokenAddress: string } | null = { chain: 'bsc', tokenAddress: TOKEN };
  const book = new FomoPositionBook({
    getMeta: (k) => meta.get(k) ?? null,
    setMeta: (k, v) => void meta.set(k, v),
    cfg: () => cfg,
    enabled: () => true,
    currentToken: () => current,
    priceUsd: async () => price,
    seller: {
      balanceRaw: async (id) => balances.get(id) ?? 0n,
      sell: async (id) => {
        sold.push(id);
        balances.set(id, 0n);
        return '0xabcdef1234';
      },
    },
    now: () => now,
    random: () => 0.5,
  });
  return {
    book,
    sold,
    meta,
    setPrice: (p: number | null) => void (price = p),
    advance: (ms: number) => void (now += ms),
    setBalance: (id: number, b: bigint) => void balances.set(id, b),
    setCurrent: (c: typeof current) => void (current = c),
  };
}
const settle = () => new Promise((r) => setTimeout(r, 10));

test('nowa pozycja, kolejny Thesis dopisuje się do niej', async () => {
  const t = setup();
  await t.book.onPublished({ id: 1, label: 'a' }, 'bsc', TOKEN, 12);
  const p = await t.book.onPublished({ id: 1, label: 'a' }, 'bsc', TOKEN, 0);
  assert.equal(p.theses, 2);
  assert.equal(p.investedUsd, 12);
  assert.equal(t.book.roundOf(TOKEN, 1), 2);
  assert.equal(t.book.valueUsd(p), 12);
});

test('dokupienie liczy średnią cenę wejścia', async () => {
  const t = setup();
  await t.book.onPublished({ id: 1, label: 'a' }, 'bsc', TOKEN, 10);
  t.setPrice(0.5);
  t.advance(10_000);
  const p = await t.book.onPublished({ id: 1, label: 'a' }, 'bsc', TOKEN, 10);
  assert.equal(p.investedUsd, 20);
  assert.ok(Math.abs(p.entryPrice! - 20 / 30) < 1e-9);
  assert.equal(p.topUps, 1);
});

test('stop-loss sprzedaje od razu', async () => {
  const t = setup();
  t.setBalance(1, 100n);
  await t.book.onPublished({ id: 1, label: 'a' }, 'bsc', TOKEN, 12);
  t.setPrice(0.79);
  t.advance(10_000);
  await t.book.tick();
  await settle();
  assert.deepEqual(t.sold, [1]);
  const st = t.book.status();
  assert.equal(st.open.length, 0);
  assert.match(st.closed[0]!.reason, /stop-loss/);
});

test('trailing stop po wzroście', async () => {
  const t = setup({ stopLossPct: 50 });
  t.setBalance(1, 100n);
  await t.book.onPublished({ id: 1, label: 'a' }, 'bsc', TOKEN, 12);
  t.setPrice(2);
  t.advance(10_000);
  await t.book.tick();
  assert.equal(t.sold.length, 0);
  t.setPrice(1.55);
  t.advance(10_000);
  await t.book.tick();
  await settle();
  assert.deepEqual(t.sold, [1]);
  assert.match(t.book.status().closed[0]!.reason, /trailing/);
});

test('koniec czasu: wyjścia po kolei z odstępem', async () => {
  const t = setup();
  for (const id of [1, 2]) {
    t.setBalance(id, 100n);
    await t.book.onPublished({ id, label: `k${id}` }, 'bsc', TOKEN, 12);
  }
  t.advance(21 * 60_000);
  await t.book.tick();
  await settle();
  assert.equal(t.sold.length, 1);
  t.advance(10_000);
  await t.book.tick();
  await settle();
  assert.equal(t.sold.length, 1, 'odstęp 30 s jeszcze nie minął');
  t.advance(25_000);
  await t.book.tick();
  await settle();
  assert.equal(t.sold.length, 2);
});

test('zmiana tokena zamyka pozycję; konto w trakcie wyjścia jest zajęte', async () => {
  const t = setup();
  t.setBalance(1, 100n);
  await t.book.onPublished({ id: 1, label: 'a' }, 'bsc', TOKEN, 12);
  t.setCurrent({ chain: 'bsc', tokenAddress: '0xOther' });
  t.advance(10_000);
  await t.book.tick();
  await settle();
  assert.deepEqual(t.sold, [1]);
  assert.match(t.book.status().closed[0]!.reason, /zmiana tokena/);
});

test('księga przeżywa restart', async () => {
  const t = setup();
  await t.book.onPublished({ id: 7, label: 'x' }, 'bsc', TOKEN, 12);
  const raw = t.meta.get('fomo.positions')!;
  const again = new FomoPositionBook({
    getMeta: () => raw,
    setMeta: () => {},
    cfg: () => ({ holdMinMinutes: 20, holdMaxMinutes: 40, stopLossPct: 20, trailingPct: 20, exitGapMinSec: 20, exitGapMaxSec: 60 }),
    enabled: () => true,
    currentToken: () => null,
    priceUsd: async () => null,
    seller: undefined,
  });
  assert.equal(again.get(7)?.theses, 1);
  assert.equal(again.roundOf(TOKEN, 7), 1);
});

function graceSetup() {
  let now = 1_000_000;
  let running: { chain: string; tokenAddress: string } | null = null;
  const sold: number[] = [];
  const bal = new Map<number, bigint>();
  const book = new FomoPositionBook({
    getMeta: () => null,
    setMeta: () => {},
    cfg: () => ({ holdMinMinutes: 60, holdMaxMinutes: 60, stopLossPct: 0, trailingPct: 0, exitGapMinSec: 30, exitGapMaxSec: 30 }),
    enabled: () => true,
    currentToken: () => running,
    runningSessionToken: () => running,
    priceUsd: async () => 1,
    seller: { balanceRaw: async (id) => bal.get(id) ?? 0n, sell: async (id) => (sold.push(id), bal.set(id, 0n), '0xabcdef1234') },
    now: () => now,
    random: () => 0.5,
  });
  return { book, sold, bal, advance: (ms: number) => void (now += ms), setRunning: (r: typeof running) => void (running = r) };
}

test('koniec sesji: restart na tym samym tokenie w karencji zostawia pozycje', async () => {
  const t = graceSetup();
  t.bal.set(1, 100n);
  await t.book.onPublished({ id: 1, label: 'a' }, 'bsc', TOKEN, 12);
  t.book.scheduleLiquidation({ chain: 'bsc', tokenAddress: TOKEN }, 'koniec sesji', 600_000);
  t.advance(60_000);
  await t.book.tick();
  await settle();
  assert.equal(t.sold.length, 0, 'cel calloutów zniknął, ale to karencja — bez sprzedaży');
  t.setRunning({ chain: 'bsc', tokenAddress: TOKEN.toLowerCase() });
  await t.book.tick();
  assert.equal(t.book.pendingLiquidation(), null);
  t.advance(700_000);
  await t.book.tick();
  await settle();
  assert.equal(t.sold.length, 0);
  assert.equal(t.book.status().open.length, 1);
});

test('koniec sesji: bez nowej sesji po karencji wszystko sprzedane', async () => {
  const t = graceSetup();
  for (const id of [1, 2]) {
    t.bal.set(id, 100n);
    await t.book.onPublished({ id, label: `k${id}` }, 'bsc', TOKEN, 12);
  }
  t.book.scheduleLiquidation({ chain: 'bsc', tokenAddress: TOKEN }, 'koniec sesji', 600_000);
  t.advance(601_000);
  await t.book.tick();
  await settle();
  t.advance(4_000);
  await t.book.tick();
  await settle();
  assert.equal(t.sold.length, 2);
  assert.match(t.book.status().closed[0]!.reason, /koniec sesji/);
});
