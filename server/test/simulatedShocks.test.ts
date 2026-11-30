import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SimulatedMarketProvider } from '../src/market/simulatedProvider.ts';

// Symulator rynku: nagłe zdarzenia (pump/dump) do testowania strategii w trudnych warunkach.
const sim = (shocks: boolean) =>
  new SimulatedMarketProvider(
    () => 150,
    () => 'SOL',
    { shocks },
  );

test('symulator: bez zdarzeń przebieg ceny nie zależy od opcji, gdy żadne zdarzenie nie wystąpiło', async () => {
  // ten sam adres = to samo ziarno; jeśli w historii nie było zdarzenia, ceny muszą być identyczne
  const addr = 'ShockTestAddr111111111111111111111111111111';
  const a = sim(false);
  const b = sim(true);
  const ta = await a.resolveToken(addr, 'solana');
  const tb = await b.resolveToken(addr, 'solana');
  const candlesA = (await a.fetchCandles(ta, 15, 1200))!;
  const candlesB = (await b.fetchCandles(tb, 15, 1200))!;
  // porównujemy tylko do pierwszej różnicy — jeśli różnica jest, to w B musiało wystąpić zdarzenie
  const firstDiff = candlesA.findIndex((c, i) => c.close !== candlesB[i]?.close);
  if (firstDiff === -1) assert.equal(b.currentShock(addr), null);
  else assert.ok(firstDiff > 0, 'pierwsza świeca musi być wspólna');
});

test('symulator: wymuszona wyprzedaż (dump) — przewaga sprzedaży i spadek ceny', async () => {
  const addr = 'DumpTestAddr2222222222222222222222222222222';
  const s = sim(false);
  const token = await s.resolveToken(addr, 'solana');
  const before = (await s.fetchSnapshot(token)).priceUsd;
  assert.ok(s.triggerShock(addr, 'dump', 90));
  assert.equal(s.currentShock(addr), 'dump');
  // przesuń symulację o 90 s, podmieniając zegar
  const realNow = Date.now;
  const start = realNow();
  try {
    Date.now = () => start + 90_000;
    const snap = await s.fetchSnapshot(token);
    const { trades } = await s.fetchTrades(token, 0);
    const recent = trades.filter((t) => t.ts > start);
    const sells = recent.filter((t) => t.side === 'sell').length;
    const buys = recent.length - sells;
    assert.ok(recent.length >= 60, `w 90 s zdarzenia powinno być dużo transakcji (jest ${recent.length})`);
    assert.ok(sells > buys * 2, `sprzedaże powinny wyraźnie przeważać (${sells} sprz. / ${buys} kup.)`);
    assert.ok(snap.priceUsd < before * 0.9, `cena powinna mocno spaść (${before} → ${snap.priceUsd})`);
  } finally {
    Date.now = realNow;
  }
});

test('symulator: wymuszony skok (pump) — przewaga kupna i wzrost ceny, potem koniec zdarzenia', async () => {
  const addr = 'PumpTestAddr3333333333333333333333333333333';
  const s = sim(false);
  const token = await s.resolveToken(addr, 'solana');
  const before = (await s.fetchSnapshot(token)).priceUsd;
  assert.ok(s.triggerShock(addr, 'pump', 60));
  const realNow = Date.now;
  const start = realNow();
  try {
    Date.now = () => start + 60_000;
    const snap = await s.fetchSnapshot(token);
    const { trades } = await s.fetchTrades(token, 0);
    const recent = trades.filter((t) => t.ts > start);
    const buys = recent.filter((t) => t.side === 'buy').length;
    assert.ok(buys > (recent.length - buys) * 2, 'kupna powinny wyraźnie przeważać');
    assert.ok(snap.priceUsd > before * 1.1, `cena powinna mocno wzrosnąć (${before} → ${snap.priceUsd})`);
    Date.now = () => start + 70_000;
    await s.fetchSnapshot(token);
    assert.equal(s.currentShock(addr), null, 'po czasie trwania zdarzenie się kończy');
  } finally {
    Date.now = realNow;
  }
});

test('symulator: zdarzenia losowe pojawiają się rzadko, z przerwą między nimi', async () => {
  const s = sim(true);
  let seen = 0;
  for (let i = 0; i < 20; i++) {
    const addr = `RandomShockAddr${i}`.padEnd(44, 'x');
    await s.resolveToken(addr, 'solana'); // 3 h historii
    if (s.currentShock(addr)) seen++;
  }
  // zdarzenie trwa 30–120 s, a pojawia się ~raz na 30 min (+10 min przerwy) — w danej chwili rzadko trwa
  assert.ok(seen <= 6, `zdarzenie trwa w zbyt wielu symulacjach naraz (${seen}/20)`);
  assert.equal(s.triggerShock('nieznany-adres', 'pump'), false);
});
