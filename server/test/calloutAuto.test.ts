import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionRecord } from '../../shared/types.ts';
import { FOMO_MIN_VISIBLE_USD } from '../../shared/calloutPlatforms.ts';
import { CalloutAutoPublisher, fomoChainFor, gmgnChainFor, manualCalloutRule, type AutoDriver, type CalloutAutoDeps } from '../src/services/calloutAuto.ts';

// Auto-publikacja calloutów na serwerze: losowe zalogowane konto, zakup pozycji pod callout, gdy jej nie ma,
// blokada sprzedaży od chwili wylosowania.

const session = { id: 7, chain: 'solana', tokenAddress: 'Tok111', tokenSymbol: 'TOK', status: 'running' } as unknown as SessionRecord;
const ALL_TIERS = { pumpfun: { tiers: 'all' }, gmgn: { tiers: 'all' }, fomo: { tiers: 'all' } } as const;

function setup(over: Partial<CalloutAutoDeps> = {}, driver: Partial<AutoDriver> = {}, enabled = true) {
  const events: string[] = [];
  const held = new Set<number>();
  let open = new Set([2]);
  const values = new Map<number, number>();
  const published: { address: string; text: string }[] = [];
  const d: AutoDriver = {
    supports: (c) => c === 'solana',
    loggedIn: async (addrs) => new Set(addrs),
    publish: async (address, _s, text) => {
      events.push(`publish:${address}:held=${[...held].join(',')}`);
      published.push({ address, text });
      return { status: 'ready', message: 'ok' };
    },
    ...driver,
  };
  let meta: string | null = null;
  const deps: CalloutAutoDeps = {
    getMeta: () => meta,
    setMeta: (_k, v) => (meta = v),
    activeSession: () => session,
    tokenSymbol: () => 'TOK',
    templates: () => ['gm {ticker}'],
    walletsFor: (p) => (p === 'gmgn' ? [{ id: 1, address: 'A1', label: 'one' }, { id: 2, address: 'A2', label: 'two' }] : []),
    openPositionWalletIds: () => open,
    hold: (id) => {
      events.push(`hold:${id}`);
      held.add(id);
      return () => {
        events.push(`release:${id}`);
        held.delete(id);
      };
    },
    isHeld: (id) => held.has(id),
    buyFor: (id, minUsd) => {
      events.push(`buy:${id}:held=${[...held].join(',')}${minUsd ? `:min=${minUsd}` : ''}`);
      open = new Set([...open, id]);
      values.set(id, Math.max(minUsd, 1));
      return { orderId: 100 + id };
    },
    positionValueUsd: (id) => (open.has(id) ? (values.get(id) ?? 5) : 0),
    orderStatus: () => ({ status: 'filled', error: null }),
    drivers: { pumpfun: d, gmgn: d, fomo: d },
    sleep: async () => {},
    random: () => 0,
    ...over,
  };
  const auto = new CalloutAutoPublisher(deps);
  auto.setConfig({ platforms: ALL_TIERS });
  if (enabled) auto.setConfig({ enabled: true });
  return { auto, events, published, values, setOpen: (s: Set<number>) => (open = s) };
}

test('publikuje z konta z otwartą pozycją, blokada sprzedaży przed odliczaniem i w trakcie publikacji', async () => {
  const { auto, events, published } = setup();
  const r = await auto.publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'two');
  assert.deepEqual(published, [{ address: 'A2', text: 'gm $TOK' }]);
  assert.deepEqual(events, ['hold:2', 'publish:A2:held=2', 'release:2']);
});

test('pozycja zamknięta w czasie odliczania → to konto bez publikacji, blokada zwolniona, próba z kolejnym kontem', async () => {
  const ctx = setup();
  const { auto, events, published } = ctx;
  const base = (auto as unknown as { d: CalloutAutoDeps }).d;
  let calls = 0;
  // portfel 2: pozycja jest przy wyborze, znika w czasie odliczania; portfel 1 dostaje zakup i publikuje
  const r = await new CalloutAutoPublisher({
    ...base,
    openPositionWalletIds: (sid) => {
      const open = new Set(base.openPositionWalletIds(sid));
      if (calls++ >= 1) open.delete(2);
      return open;
    },
  }).publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'one');
  assert.deepEqual(published, [{ address: 'A1', text: 'gm $TOK' }]);
  assert.deepEqual(events, ['hold:2', 'release:2', 'hold:1', 'buy:1:held=1', 'publish:A1:held=1', 'release:1']);
});

test('konto bez środków na platformie (FOMO: USDC) albo wylogowane → kolejne konto w tej samej rundzie', async () => {
  const results: Record<string, { status: 'no_funds' | 'login_required' | 'ready'; message: string }> = {
    A1: { status: 'no_funds', message: 'Na koncie fomo jest .83 do wydania' },
    A2: { status: 'ready', message: 'ok' },
  };
  const ctx = setup({ random: () => 0.99 }, { publish: async (address) => results[address]! });
  ctx.setOpen(new Set([1, 2]));
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'two');
});

test('sprzedaż z portfela już się wykonuje → konto pominięte (blokada by jej nie zatrzymała)', async () => {
  const ctx = setup({ isSellingNow: (id) => id === 2 });
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'one');
  assert.deepEqual(ctx.events, ['hold:2', 'release:2', 'hold:1', 'buy:1:held=1', 'publish:A1:held=1', 'release:1']);
});

test('saldo chwilowo nieznane (RPC, sesja 51) → czeka i ponawia zakup zamiast kończyć rundę odmową', async () => {
  // pierwsze 3 próby trafiają w odświeżanie salda, czwarta przechodzi
  let attempts = 0;
  const ctx = setup({ random: () => 0.99, buyBlocked: () => (attempts <= 3 ? 'saldo portfeli w trakcie odświeżania (RPC)' : null) });
  ctx.setOpen(new Set());
  const base = (ctx.auto as unknown as { d: CalloutAutoDeps }).d;
  const r = await new CalloutAutoPublisher({
    ...base,
    buyFor: (id, min) => {
      if (attempts++ < 3) throw new Error('saldo portfeli nieznane (RPC) — nowe zakupy wstrzymane do odczytu salda');
      return base.buyFor(id, min);
    },
  }).publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'one');
  assert.deepEqual(ctx.events, ['hold:1', 'buy:1:held=1', 'publish:A1:held=1', 'release:1']);
});

test('saldo nieznane przez cały czas → po oknie ponawiania odmowa z informacją, bez pętli w nieskończoność', async () => {
  const ctx = setup({
    buyBlocked: () => 'saldo portfeli w trakcie odświeżania (RPC)',
    buyFor: () => {
      throw new Error('saldo portfeli nieznane (RPC)');
    },
  });
  ctx.setOpen(new Set());
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'skipped');
  assert.match(r.message, /czekałem 60 s/);
});

test('FOMO: bot nie może kupić (brak SOL) → publikuje i tak, platforma kupi sama za USDC', async () => {
  const ctx = setup(
    {
      random: () => 0.99,
      walletsFor: (p) => (p === 'fomo' ? [{ id: 1, address: 'A1', label: 'one' }] : []),
      buyFor: () => {
        throw new Error('niewystarczające saldo portfela #1');
      },
    },
    { selfBuys: true },
  );
  ctx.setOpen(new Set());
  const r = await ctx.auto.publishOn('fomo', session);
  assert.equal(r.status, 'ready');
  assert.deepEqual(ctx.published, [{ address: 'A1', text: 'gm $TOK' }]);
});

test('wszystkie konta odrzucone → w dzienniku powody (bez powtórzeń), nie tylko pierwszy', async () => {
  const ctx = setup({
    buyFor: (id) => {
      throw new Error(`niewystarczające saldo portfela #${id}`);
    },
  });
  ctx.setOpen(new Set());
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'skipped');
  assert.match(r.message, /one: niewystarczające saldo portfela #1/);
  assert.match(r.message, /two: niewystarczające saldo portfela #2/);
});

test('konto bez pozycji: najpierw zakup pod callout (sprzedaż już zablokowana), potem publikacja', async () => {
  const { auto, events, published } = setup({ random: () => 0.99 });
  const r = await auto.publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'one');
  assert.deepEqual(published, [{ address: 'A1', text: 'gm $TOK' }]);
  assert.deepEqual(events, ['hold:1', 'buy:1:held=1', 'publish:A1:held=1', 'release:1']);
});

test('ryzyko odmawia zakupu na jednym koncie → próbuje następne', async () => {
  const ctx = setup({ random: () => 0.99 });
  ctx.setOpen(new Set());
  const base = (ctx.auto as unknown as { d: CalloutAutoDeps }).d;
  const r = await new CalloutAutoPublisher({
    ...base,
    buyFor: (id) => {
      if (id === 1) throw new Error('niewystarczające saldo portfela #1');
      return base.buyFor(id, 0);
    },
  }).publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'two');
  assert.deepEqual(ctx.events, ['hold:1', 'release:1', 'hold:2', 'buy:2:held=2', 'publish:A2:held=2', 'release:2']);
});

test('zakup pod callout nieudany → bez publikacji i bez kolejnych zakupów', async () => {
  const ctx = setup({ random: () => 0.99, orderStatus: () => ({ status: 'failed', error: 'slippage' }) });
  ctx.setOpen(new Set());
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'no_position');
  assert.match(r.message, /slippage/);
  assert.equal(ctx.published.length, 0);
  assert.deepEqual(ctx.events, ['hold:1', 'buy:1:held=1', 'release:1']);
});

test('pump.fun: konto bez pozycji kupuje od razu za kwotę z ustawień (min. platformy), konto z za małą pozycją idzie na koniec', async () => {
  const pumpDriver: Partial<AutoDriver> = { minPositionUsd: () => 1, positionBuyUsd: () => 1.2 };
  const ctx = setup({ random: () => 0.99, walletsFor: (p) => (p === 'pumpfun' ? [{ id: 1, address: 'A1', label: 'one' }, { id: 2, address: 'A2', label: 'two' }] : []) }, pumpDriver);
  // portfel 2 ma pozycję za $0.40 (poniżej $1) — pierwszy idzie portfel 1 bez pozycji
  ctx.values.set(2, 0.4);
  const r = await ctx.auto.publishOn('pumpfun', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'one');
  assert.deepEqual(ctx.events, ['hold:1', 'buy:1:held=1:min=1.2', 'publish:A1:held=1', 'release:1']);
});

test('pump.fun: pozycja poniżej minimum → dokupienie pod callout przed publikacją', async () => {
  const ctx = setup({}, { minPositionUsd: () => 1, positionBuyUsd: () => 1.2 });
  ctx.values.set(2, 0.4);
  ctx.setOpen(new Set([1, 2]));
  ctx.values.set(1, 0.3);
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.match(ctx.events.join(' '), /buy:(\d):held=\1:min=1\.2 publish:A\1:held=\1/);
});

test('zawieszona publikacja: po limicie czasu przestaje czekać i zwalnia blokadę sprzedaży', async () => {
  const ctx = setup({ publishTimeoutMs: 30 }, { publish: () => new Promise(() => {}) });
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'partial');
  assert.match(r.message, /przestałem czekać/);
  assert.deepEqual(ctx.events, ['hold:2', 'release:2']);
});

test('runda: platformy publikują równolegle — zawieszony pump.fun nie blokuje GMGN i FOMO', async () => {
  const wallets: Record<string, { id: number; address: string; label: string }[]> = {
    pumpfun: [{ id: 1, address: 'P1', label: 'pump' }],
    gmgn: [{ id: 2, address: 'G1', label: 'gmgn' }],
    fomo: [{ id: 3, address: 'F1', label: 'fomo' }],
  };
  let releasePump: () => void = () => {};
  const published: string[] = [];
  const ctx = setup(
    { walletsFor: (p) => wallets[p] ?? [], publishTimeoutMs: 60_000 },
    {
      publish: (address) => {
        if (address === 'P1') return new Promise((r) => (releasePump = () => r({ status: 'ready', message: 'ok' })));
        published.push(address);
        return Promise.resolve({ status: 'ready', message: 'ok' });
      },
    },
  );
  ctx.setOpen(new Set([1, 2, 3]));
  const round = ctx.auto.runRound();
  for (let i = 0; i < 50 && published.length < 2; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(published.sort(), ['F1', 'G1'], 'GMGN i FOMO opublikowane, choć pump.fun jeszcze trwa');
  assert.equal(ctx.auto.status().current, 'pump.fun');
  releasePump();
  await round;
  assert.deepEqual(ctx.auto.status().history.map((h) => h.platform).sort(), ['FOMO', 'GMGN', 'pump.fun']);
  assert.equal(ctx.auto.status().running, false);
});

test('niezalogowane konta są pomijane → skipped', async () => {
  const { auto, published } = setup({}, { loggedIn: async () => new Set() });
  const r = await auto.publishOn('gmgn', session);
  assert.equal(r.status, 'skipped');
  assert.equal(published.length, 0);
});

test('bez szablonów nic nie publikuje', async () => {
  const { auto, published } = setup({ templates: () => [] });
  const r = await auto.publishOn('gmgn', session);
  assert.equal(r.status, 'skipped');
  assert.equal(published.length, 0);
});

test('planowanie: wyłączone albo bez sesji nie planuje; pierwsza publikacja po 10–30 s, kolejne co 60/N s', async () => {
  let now = 1_000_000;
  const { auto } = setup({ now: () => now, random: () => 0.5 }, {}, false);
  auto.tick();
  assert.equal(auto.status().nextAt, null);
  auto.setConfig({ enabled: true });
  assert.equal(auto.status().nextAt, now + 20_000, 'pierwsza po 10–30 s');
  now += 20_000;
  auto.tick(); // start pierwszej publikacji — kolejny termin od razu, nie po jej zakończeniu
  assert.equal(auto.status().nextAt, now + 30_000, '2 na minutę → co ~30 s');
  while (auto.status().running) await new Promise((r) => setImmediate(r));
  // wyłączenie i ponowne włączenie: znowu szybka pierwsza
  auto.setConfig({ enabled: false });
  auto.setConfig({ enabled: true });
  assert.equal(auto.status().nextAt, now + 20_000);
  const stopped = setup({ now: () => now, activeSession: () => ({ ...session, status: 'stopped' }) as SessionRecord }, {}, false);
  stopped.auto.setConfig({ enabled: true });
  assert.equal(stopped.auto.status().nextAt, null);
});

test('tempo: ~2 callouty na minutę na platformę, do 3 naraz, każdy z innego konta (publikacja trwa dłużej niż odstęp)', async () => {
  let now = 1_000_000;
  const wallets = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, address: `G${i + 1}`, label: `g${i + 1}` }));
  const started: string[] = [];
  const finish: (() => void)[] = [];
  const { auto } = setup(
    { now: () => now, random: () => 0.5, walletsFor: (p) => (p === 'gmgn' ? wallets : []) },
    {
      publish: (address) => {
        started.push(address);
        return new Promise((r) => finish.push(() => r({ status: 'ready', message: 'ok' })));
      },
    },
  );
  auto.setConfig({ enabled: true, perMinute: 2, maxParallel: 3 });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  // 2 minuty co 2 s; publikacje „wiszą” (dłuższe niż odstęp)
  for (let t = 0; t <= 120_000; t += 2_000) {
    auto.tick();
    await flush();
    now += 2_000;
  }
  assert.equal(started.length, 3, 'po 3 naraz limit — czwarta czeka na wolne miejsce');
  assert.equal(new Set(started).size, 3, 'trzy różne konta');
  assert.match(auto.status().current ?? '', /GMGN ×3/);
  // zwalniamy publikacje → harmonogram dobiera kolejne, znowu z innych kont
  finish.splice(0).forEach((f) => f());
  await flush();
  for (let t = 0; t < 30_000; t += 2_000) {
    auto.tick();
    await flush();
    now += 2_000;
  }
  assert.ok(started.length >= 4, `kolejne publikacje po zwolnieniu miejsc (${started.length})`);
  assert.equal(new Set(started).size, started.length, 'bez powtórzeń kont, dopóki są nieużyte');
  finish.splice(0).forEach((f) => f());
});

test('tempo bez blokad: publikacje krótkie → w 2 minuty ~4 callouty na platformę', async () => {
  let now = 1_000_000;
  const wallets = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, address: `G${i + 1}`, label: `g${i + 1}` }));
  const { auto, published } = setup({ now: () => now, random: () => 0.5, walletsFor: (p) => (p === 'gmgn' ? wallets : []) });
  auto.setConfig({ enabled: true, perMinute: 2 });
  for (let t = 0; t <= 120_000; t += 2_000) {
    auto.tick();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    now += 2_000;
  }
  // pierwsza po 20 s, potem co 30 s: 20, 50, 80, 110 s → 4
  assert.equal(published.length, 4, `opublikowano ${published.length}`);
});

test('pump.fun: po nieużytych kontach wraca do użytych (aktualizacja calloutu); konto z „duplicate” odpada do końca sesji', async () => {
  const results: Record<string, 'ready' | 'duplicate'> = { A1: 'ready', A2: 'ready' };
  const order: string[] = [];
  const ctx = setup(
    { walletsFor: (p) => (p === 'pumpfun' ? [{ id: 1, address: 'A1', label: 'one' }, { id: 2, address: 'A2', label: 'two' }] : []) },
    {
      publish: async (address) => {
        order.push(address);
        return { status: results[address]!, message: results[address] === 'ready' ? 'ok' : 'aktywny callout, brak aktualizacji' };
      },
    },
  );
  ctx.setOpen(new Set([1, 2]));
  const a = await ctx.auto.publishOn('pumpfun', session);
  const b = await ctx.auto.publishOn('pumpfun', session);
  assert.notEqual(a.account, b.account, 'najpierw dwa różne konta');
  // trzecia: oba użyte → najdawniej użyte (pump.fun opublikuje aktualizację)
  const c = await ctx.auto.publishOn('pumpfun', session);
  assert.equal(c.account, a.account);
  // konto bez możliwości aktualizacji (duplicate) odpada — dalej tylko drugie
  results[order.at(-1)!] = 'duplicate';
  const blockedAddr = order.at(-1)!;
  await ctx.auto.publishOn('pumpfun', session); // duplicate → kolejne konto w tej samej rundzie
  order.length = 0;
  await ctx.auto.publishOn('pumpfun', session);
  await ctx.auto.publishOn('pumpfun', session);
  assert.ok(!order.includes(blockedAddr), 'konto z duplicate nie wraca w tej sesji');
});
test('konfiguracja: częściowa zmiana platformy zachowuje resztę', () => {
  const { auto } = setup();
  auto.setConfig({ platforms: { fomo: { enabled: false } } });
  const c = auto.getConfig();
  assert.equal(c.platforms.fomo.enabled, false);
  assert.equal(c.platforms.fomo.buyMinUsd, 10); // domyślnie dokładnie minimum widoczności
  assert.equal(c.platforms.gmgn.enabled, true);
});

test('mapowanie sieci sesji na sieci platform', () => {
  assert.equal(gmgnChainFor('solana'), 'sol');
  assert.equal(gmgnChainFor('bsc'), 'bsc');
  assert.equal(gmgnChainFor('robinhood'), null);
  assert.equal(fomoChainFor('bsc'), 'bnb');
  assert.equal(fomoChainFor('solana'), 'solana');
});

test('withTimeout: wolny odczyt stanu konta nie wstrzymuje odpowiedzi — po limicie wartość zastępcza', async () => {
  const { withTimeout } = await import('../src/services/pumpCalloutBrowser.ts');
  const never = new Promise<string>(() => {});
  assert.equal(await withTimeout(never, 20, () => 'cache'), 'cache');
  assert.equal(await withTimeout(Promise.resolve('fresh'), 1000, () => 'cache'), 'fresh');
});

test('rotacja: konto, które już opublikowało w tej sesji, idzie na koniec — kolejna runda bierze inne', async () => {
  const ctx = setup({ random: () => 0 });
  ctx.setOpen(new Set([1, 2]));
  const r1 = await ctx.auto.publishOn('gmgn', session);
  const r2 = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r1.status, 'ready');
  assert.equal(r2.status, 'ready');
  assert.notEqual(r1.account, r2.account, 'dwie rundy — dwa różne konta');
  // trzecia runda: oba użyte → najdawniej użyte
  const r3 = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r3.account, r1.account);
});

test('pump.fun „already have a live callout” (duplicate) → kolejne konto w tej rundzie, a to konto oznaczone jako użyte', async () => {
  let calls = 0;
  const ctx = setup(
    { random: () => 0 },
    {
      publish: async (address) => {
        calls++;
        return address === 'A2' ? { status: 'duplicate', message: 'aktywny callout' } : { status: 'ready', message: 'ok' };
      },
    },
  );
  ctx.setOpen(new Set([1, 2]));
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.equal(r.account, 'one');
  assert.equal(calls, 2);
  // następna runda: oba „użyte”, najdawniej — A2 (duplikat) przed A1
  ctx.published.length = 0;
  const again = await ctx.auto.publishOn('gmgn', session);
  assert.equal(again.account, 'one', 'po duplikacie A2 i tak oddaje konto, publikuje A1');
});

test('bez sesji: wklejony CA jest celem — publikacja bez blokady i bez zakupu przez bota; sesja ma pierwszeństwo', async () => {
  let active: SessionRecord | null = null;
  const targets: string[] = [];
  const ctx = setup(
    {
      activeSession: () => active,
      resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca token' }),
      walletsFor: (p, t) => (p === 'gmgn' ? [{ id: 1, address: t.session ? 'S1' : 'C1', label: 'one' }] : []),
    },
    {
      pageBuys: true,
      publish: async (address, t, text) => {
        targets.push(`${address}:${t.tokenAddress}:${text}`);
        return { status: 'ready', message: 'ok' };
      },
    },
  );
  assert.equal(ctx.auto.status().target, null, 'ani sesji, ani CA');

  const st = await ctx.auto.setToken(' CaMint111 ');
  assert.deepEqual(st.target, { source: 'ca', address: 'CaMint111', chain: 'solana', symbol: 'CA' });
  assert.deepEqual(ctx.auto.getConfig().token, { address: 'CaMint111', chain: 'solana', symbol: 'CA', name: 'Ca token' });
  // zwykła zmiana ustawień nie kasuje CA
  ctx.auto.setConfig({ perMinute: 3, token: null });
  assert.equal(ctx.auto.getConfig().token?.address, 'CaMint111');

  const r = await ctx.auto.publishOn('gmgn', ctx.auto.target()!);
  assert.equal(r.status, 'ready');
  assert.deepEqual(targets, ['C1:CaMint111:gm $CA']);
  assert.deepEqual(ctx.events, [], 'bez sesji: bez blokady sprzedaży i bez zakupu przez bota');

  active = session;
  assert.equal(ctx.auto.status().target?.source, 'session', 'działająca sesja ma pierwszeństwo przed CA');
  assert.equal(ctx.auto.clearToken().config.token, null);
});

test('platforma bez wymogu pozycji (GMGN): w sesji bot nie kupuje pod callout, publikuje od razu', async () => {
  const ctx = setup({}, { needsPosition: false });
  ctx.setOpen(new Set());
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.ok(!ctx.events.some((e) => e.startsWith('buy:')), ctx.events.join(' '));
});

test('reguły platform: domyślnie GMGN i FOMO publikują tylko premium, pump.fun wszystkie; kwoty z progów widoczności', async () => {
  const wallets = [
    { id: 1, address: 'S1', label: 'zwykly', tier: 'standard' as const },
    { id: 2, address: 'P2', label: 'premium', tier: 'premium' as const },
  ];
  const published: string[] = [];
  const buys: string[] = [];
  const driver: Partial<AutoDriver> = {
    publish: async (address) => {
      published.push(address);
      return { status: 'ready', message: 'ok' };
    },
  };
  const auto = new CalloutAutoPublisher({
    getMeta: () => null,
    setMeta: () => undefined,
    activeSession: () => session,
    tokenSymbol: () => 'TOK',
    templates: () => ['gm'],
    walletsFor: () => wallets,
    openPositionWalletIds: () => new Set([1, 2]),
    hold: () => () => undefined,
    isHeld: () => false,
    buyFor: (id, usd) => {
      buys.push(`${id}:${usd}`);
      return { orderId: 1 };
    },
    positionValueUsd: () => 50,
    orderStatus: () => ({ status: 'filled', error: null }),
    drivers: {
      pumpfun: { supports: () => true, loggedIn: async (a) => new Set(a), publish: driver.publish! },
      gmgn: { supports: () => true, loggedIn: async (a) => new Set(a), publish: driver.publish! },
      fomo: { supports: () => true, loggedIn: async (a) => new Set(a), publish: driver.publish! },
    },
    sleep: async () => {},
    random: () => 0,
  });
  const cfg = auto.getConfig();
  assert.equal(cfg.platforms.gmgn.tiers, 'premium');
  assert.equal(cfg.platforms.fomo.tiers, 'premium');
  assert.equal(cfg.platforms.pumpfun.tiers, 'all');
  assert.ok(cfg.platforms.fomo.buyMinUsd >= FOMO_MIN_VISIBLE_USD, 'FOMO: pozycja co najmniej z progu widoczności');
  assert.deepEqual([cfg.platforms.gmgn.buyMinUsd, cfg.platforms.gmgn.buyMaxUsd], [5, 10]);
  // poniżej progu widoczności FOMO nie da się ustawić
  assert.throws(() => auto.setConfig({ platforms: { fomo: { buyMinUsd: 5 } } }));

  auto.setConfig({ enabled: true });
  assert.equal((await auto.publishOn('fomo', session)).status, 'ready');
  assert.equal((await auto.publishOn('gmgn', session)).status, 'ready');
  assert.deepEqual(published, ['P2', 'P2'], 'GMGN i FOMO tylko z konta premium');
  assert.deepEqual(auto.status().platformInfo.gmgn, { wallets: 1, reason: null });
  assert.equal(auto.status().platformInfo.pumpfun.wallets, 2, 'pump.fun: oba poziomy');

  // bez kont premium: platforma nie publikuje i mówi dlaczego
  wallets.splice(1, 1);
  assert.match(auto.status().platformInfo.fomo.reason ?? '', /brak kont \(tylko premium\)/);
  assert.equal((await auto.publishOn('fomo', session)).status, 'skipped');
});

test('reguły platform: bez sesji GMGN nie publikuje (strona nie kupuje pozycji), pump.fun i FOMO tak', async () => {
  const ctx = setup({ activeSession: () => null, resolveToken: async (i) => ({ address: i, chain: 'solana', symbol: 'CA', name: 'CA' }), walletsFor: () => [{ id: 1, address: 'A1', label: 'one', tier: 'premium' }] }, { pageBuys: false });
  await ctx.auto.setToken('CaMint111');
  const info = ctx.auto.status().platformInfo;
  assert.match(info.gmgn.reason ?? '', /bez sesji/);
  assert.equal((await ctx.auto.publishOn('gmgn', ctx.auto.target()!)).status, 'skipped');
});

test('ręczny callout: te same reguły co auto (poziom portfela, kwota pozycji)', () => {
  const cfg = new CalloutAutoPublisher({ getMeta: () => null } as unknown as CalloutAutoDeps).getConfig();
  assert.match(manualCalloutRule(cfg, 'fomo', 'standard').refused ?? '', /tylko premium/);
  const fomo = manualCalloutRule(cfg, 'fomo', 'premium');
  assert.equal(fomo.refused, null);
  assert.ok(fomo.buyUsd === 10 && fomo.minUsd === 10);
  const gmgn = manualCalloutRule(cfg, 'gmgn', 'premium');
  assert.ok(gmgn.buyUsd >= 5 && gmgn.buyUsd <= 10);
  assert.equal(manualCalloutRule(cfg, 'pumpfun', 'standard').refused, null);
});

test('po potwierdzonym calloucie bot sprzedaje pozycję, z której publikował — już po zwolnieniu blokady', async () => {
  const sold: number[] = [];
  const ctx = setup({
    sellPositions: (id) => {
      sold.push(id);
      return [900 + id];
    },
  });
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'ready');
  assert.deepEqual(sold, [2]);
  assert.match(r.message, /Pozycja poszła do sprzedaży \(zlecenie #902\)\./);
  assert.deepEqual(ctx.events, ['hold:2', 'publish:A2:held=2', 'release:2'], 'sprzedaż dopiero po zwolnieniu blokady');
});

test('callout niepotwierdzony (nie widać go na stronie) — pozycja zostaje', async () => {
  const sold: number[] = [];
  const ctx = setup({ sellPositions: (id) => (sold.push(id), [1]) }, { publish: async () => ({ status: 'unconfirmed', message: 'nie widzę' }) });
  const r = await ctx.auto.publishOn('gmgn', session);
  assert.equal(r.status, 'unconfirmed');
  assert.deepEqual(sold, []);
});

test('auto-callout bez sesji: tokeny kupione przez stronę platformy sprzedane po potwierdzonym calloucie', async () => {
  let balance = 40n;
  const calls: bigint[] = [];
  const ctx = setup(
    {
      activeSession: () => null,
      resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }),
      walletsFor: (p) => (p === 'pumpfun' ? [{ id: 5, address: 'P5', label: 'pump' }] : []),
      platformSell: {
        balanceRaw: async () => balance,
        sell: async (_w, _t, chain, amount) => {
          assert.equal(chain, 'solana');
          calls.push(amount);
          balance -= amount;
          return 'SIGSIGSIGSIGSIG';
        },
      },
    },
    {
      pageBuys: true,
      publish: async () => {
        balance += 1000n;
        return { status: 'ready', message: 'ok' };
      },
    },
  );
  await ctx.auto.setToken('CaMint222');
  const r = await ctx.auto.publishOn('pumpfun', ctx.auto.target()!);
  assert.equal(r.status, 'ready', r.message);
  assert.deepEqual(calls, [1000n], 'sprzedany tylko przyrost — wcześniejsze tokeny zostają');
  assert.match(r.message, /Sprzedałem tokeny kupione pod callout/);
});

test('auto-callout FOMO bez sesji: USDC pod zakup przed publikacją, reszta na SOL po niej (także po nieudanej próbie)', async () => {
  const events: string[] = [];
  let status: 'ready' | 'no_funds' = 'ready';
  const ctx = setup(
    {
      activeSession: () => null,
      resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }),
      walletsFor: (p) => (p === 'fomo' ? [{ id: 5, address: 'F5', label: 'fomo5' }] : []),
      platformSell: { balanceRaw: async () => 0n, sell: async () => 'SIG' },
    },
    {
      pageBuys: true,
      selfBuys: true,
      fundPlatformBuy: async () => (events.push('przygotowanie'), { note: ' [USDC]', restore: async () => (events.push('zwrot'), ' [reszta]') }),
      publish: async () => (events.push('publikacja'), { status, message: 'wynik' }),
    },
  );
  await ctx.auto.setToken('CaMint333');
  const r = await ctx.auto.publishOn('fomo', ctx.auto.target()!);
  assert.deepEqual(events, ['przygotowanie', 'publikacja', 'zwrot']);
  assert.match(r.message, /^wynik \[USDC\] \[reszta\]/);

  events.length = 0;
  status = 'no_funds';
  await ctx.auto.publishOn('fomo', ctx.auto.target()!);
  assert.deepEqual(events.slice(0, 3), ['przygotowanie', 'publikacja', 'zwrot'], 'niewydane USDC wraca też po nieudanej próbie');
});

test('FOMO sprzedaż na stronie: przełącznik przekazany do publikacji; sprzedane na stronie → bez sprzedaży na łańcuchu', async () => {
  let balance = 0n;
  const chainSold: bigint[] = [];
  const seenSellOnPage: (boolean | undefined)[] = [];
  const ctx = setup(
    {
      activeSession: () => null,
      resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }),
      walletsFor: (p) => (p === 'fomo' ? [{ id: 7, address: 'F7', label: 'fomo', tier: 'premium' }] : []),
      platformSell: {
        balanceRaw: async () => balance,
        sell: async (_w, _t, _c, amount) => {
          chainSold.push(amount);
          balance -= amount;
          return 'SIGSIGSIGSIGSIG';
        },
      },
    },
    {
      pageBuys: true,
      publish: async (_a, _s, _t, cfg) => {
        seenSellOnPage.push(cfg.platforms.fomo.sellOnPage);
        if (!cfg.platforms.fomo.sellOnPage) {
          balance += 1000n; // kupione, zostaje na łańcuchu do sprzedaży
          return { status: 'ready', message: 'ok', bought: true };
        }
        return { status: 'ready', message: 'ok. Po calloucie sprzedałem pozycję na stronie fomo.', bought: true, soldOnPage: true };
      },
    },
  );
  // sprzedaż od razu po calloucie (bez trzymania 60 s) — tu sprawdzamy tylko, KTÓRĘDY idzie sprzedaż
  ctx.auto.setConfig({ platforms: { fomo: { holdMode: 'sell' } } });
  await ctx.auto.setToken('CaMint444');

  // domyślnie wyłączone: jak dotąd — sprzedaż na łańcuchu
  assert.equal(ctx.auto.getConfig().platforms.fomo.sellOnPage, false);
  const off = await ctx.auto.publishOn('fomo', ctx.auto.target()!);
  assert.equal(off.status, 'ready', off.message);
  assert.deepEqual(chainSold, [1000n]);

  // włączone: strona sprzedała → łańcuch nietknięty
  ctx.auto.setConfig({ platforms: { fomo: { sellOnPage: true } } });
  const on = await ctx.auto.publishOn('fomo', ctx.auto.target()!);
  assert.equal(on.status, 'ready', on.message);
  assert.equal(on.soldOnPage, true);
  assert.deepEqual(chainSold, [1000n], 'bez drugiej sprzedaży na łańcuchu');
  assert.deepEqual(seenSellOnPage, [false, true]);
});

test('FOMO sprzedaż na stronie nieudana → sprzedaż na łańcuchu jak dotąd', async () => {
  let balance = 0n;
  const chainSold: bigint[] = [];
  const ctx = setup(
    {
      activeSession: () => null,
      resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }),
      walletsFor: (p) => (p === 'fomo' ? [{ id: 7, address: 'F7', label: 'fomo', tier: 'premium' }] : []),
      platformSell: {
        balanceRaw: async () => balance,
        sell: async (_w, _t, _c, amount) => {
          chainSold.push(amount);
          balance -= amount;
          return 'SIGSIGSIGSIGSIG';
        },
      },
    },
    {
      pageBuys: true,
      publish: async () => {
        balance += 500n;
        return { status: 'ready', message: 'ok. Sprzedaż na stronie nie wyszła — sprzedaję na łańcuchu.', bought: true };
      },
    },
  );
  ctx.auto.setConfig({ platforms: { fomo: { sellOnPage: true, holdMode: 'sell' } } });
  await ctx.auto.setToken('CaMint555');
  const r = await ctx.auto.publishOn('fomo', ctx.auto.target()!);
  assert.equal(r.status, 'ready', r.message);
  assert.deepEqual(chainSold, [500n]);
});

test('kolejka: najpierw konta bez calloutu na tym tokenie (także po restarcie), aktualizacje dopiero po całej puli', async () => {
  const order: string[] = [];
  const metaStore = new Map<string, string>();
  const make = () =>
    setup(
      {
        activeSession: () => null,
        resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }),
        getMeta: (k) => metaStore.get(k) ?? null,
        setMeta: (k, v) => void metaStore.set(k, v),
        walletsFor: (p) => (p === 'pumpfun' ? [{ id: 1, address: 'A1', label: 'one' }, { id: 2, address: 'A2', label: 'two' }, { id: 3, address: 'A3', label: 'three' }] : []),
      },
      {
        pageBuys: true,
        needsPosition: false,
        publish: async (address) => {
          order.push(address);
          return { status: 'ready', message: 'ok' };
        },
      },
    );
  let ctx = make();
  await ctx.auto.setToken('TokA111');
  await ctx.auto.publishOn('pumpfun', ctx.auto.target()!);
  await ctx.auto.publishOn('pumpfun', ctx.auto.target()!);
  const firstTwo = new Set(order);
  assert.equal(firstTwo.size, 2, 'dwa różne konta');

  // restart bota: pamięć sesji znika, zapis w meta zostaje → trzecie (jeszcze bez calloutu) idzie pierwsze
  ctx = make();
  await ctx.auto.setToken('TokA111');
  await ctx.auto.publishOn('pumpfun', ctx.auto.target()!);
  const third = order[2]!;
  assert.ok(!firstTwo.has(third), `po restarcie konto bez calloutu (${third}), nie aktualizacja`);

  // cała pula ma callout → aktualizacja od najstarszego calloutu na tym tokenie
  await ctx.auto.publishOn('pumpfun', ctx.auto.target()!);
  assert.equal(order[3], order[0], 'aktualizacja: konto z najstarszym calloutem');

  // inny token: wszystkie konta znów „świeże”
  await ctx.auto.setToken('TokB222');
  await ctx.auto.publishOn('pumpfun', ctx.auto.target()!);
  assert.ok(['A1', 'A2', 'A3'].includes(order[4]!));
  const posted = JSON.parse(metaStore.get('callout.postedOnToken')!);
  assert.equal(Object.keys(posted.pumpfun.toka111).length, 3);
  assert.equal(Object.keys(posted.pumpfun.tokb222).length, 1);
});

test('start sesji na TYM SAMYM tokenie w trakcie publikacji (wklejony CA → sesja) nie przerywa jej jako „token zmienił się”', async () => {
  let sess: unknown = null;
  const ctx = setup(
    {
      activeSession: () => sess as never,
      resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }),
      walletsFor: (p) => (p === 'gmgn' ? [{ id: 1, address: 'A1', label: 'one' }] : []),
      openPositionWalletIds: () => new Set([1]),
    },
    {
      needsPosition: false,
      publish: async () => ({ status: 'ready', message: 'ok' }),
    },
  );
  await ctx.auto.setToken('SameTok111');
  const t = ctx.auto.target()!;
  // sesja na tym samym tokenie startuje, zanim minie odliczanie przed publikacją
  sess = { id: 90, status: 'running', chain: 'solana', tokenAddress: 'SameTok111', tokenSymbol: 'CA' };
  const r = await ctx.auto.publishOn('gmgn', t);
  assert.equal(r.status, 'ready', r.message);
});

test('zamykanie (restart): drain czeka na trwającą publikację i nie zaczyna nowych; po limicie zwraca false', async () => {
  let finish: () => void = () => {};
  const ctx = setup(
    { activeSession: () => null, resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }) },
    {
      needsPosition: false,
      publish: () => new Promise((r) => { finish = () => r({ status: 'ready', message: 'ok' }); }),
    },
  );
  await ctx.auto.setToken('TokDrain1');
  const runs = (ctx.auto as unknown as { runs: Record<string, { inFlight: number }> }).runs;
  const launch = (ctx.auto as unknown as { launch: (p: string, t: unknown) => Promise<void> }).launch.bind(ctx.auto);
  const running = launch('gmgn', ctx.auto.target());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runs.gmgn!.inFlight, 1, 'publikacja trwa');
  assert.equal(await ctx.auto.drain(100), false, 'po limicie: dalej trwa');
  const waiting = ctx.auto.drain(5000);
  setTimeout(() => finish(), 200);
  assert.equal(await waiting, true, 'dokończona przed zamknięciem');
  await running;
});

test('koszt calloutu: zakup z komunikatu, wpływ ze sprzedaży (saldo natywne przed/po) → „Wynik calloutu” w dzienniku', async () => {
  let balance = 0n;
  let native = 50; // USD na portfelu przed sprzedażą
  const ctx = setup(
    {
      activeSession: () => null,
      resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }),
      walletsFor: (p) => (p === 'fomo' ? [{ id: 7, address: 'F7', label: 'fomo', tier: 'premium' }] : []),
      platformSell: {
        balanceRaw: async () => balance,
        sell: async (_w, _t, _c, amount) => {
          balance -= amount;
          native += 11.61; // tyle wróciło (już po gazie)
          return 'SIGSIGSIGSIGSIG';
        },
        nativeUsd: async () => native,
      },
    },
    {
      pageBuys: true,
      publish: async () => {
        balance += 1000n;
        return { status: 'ready', message: '[pozycja przed: brak] Kupiłem pozycję za $12.45. Thesis opublikowany.', bought: true };
      },
    },
  );
  ctx.auto.setConfig({ platforms: { fomo: { holdMode: 'sell' } } });
  await ctx.auto.setToken('CostTok1');
  const r = await ctx.auto.publishOn('fomo', ctx.auto.target()!);
  assert.equal(r.status, 'ready', r.message);
  assert.match(r.message, /wróciło ok\. \$11\.61\./);
  assert.match(r.message, /Wynik calloutu: −\$0\.84\./);
});

// --- sprzedaż po czasie trzymania (holdMode „timed”) przez stronę fomo
function timedSetup(sellOnPageResult: { status: 'ready' | 'partial'; message: string; soldOnPage?: boolean } | null) {
  let balance = 0n;
  const chainSold: bigint[] = [];
  const pageCalls: string[] = [];
  const ctx = setup(
    {
      activeSession: () => null,
      resolveToken: async (input) => ({ address: input, chain: 'solana', symbol: 'CA', name: 'Ca' }),
      walletsFor: (p) => (p === 'fomo' ? [{ id: 7, address: 'F7', label: 'fomo', tier: 'premium' }] : []),
      platformSell: {
        balanceRaw: async () => balance,
        sell: async (_w, _t, _c, amount) => {
          chainSold.push(amount);
          balance -= amount;
          return 'SIGSIGSIGSIGSIG';
        },
      },
    },
    {
      pageBuys: true,
      publish: async () => {
        balance += 1000n;
        return { status: 'ready', message: '[pozycja przed: brak] Kupiłem pozycję za $12.00. Thesis opublikowany.', bought: true };
      },
      ...(sellOnPageResult
        ? {
            sellOnPage: async (address: string) => {
              pageCalls.push(address);
              if (sellOnPageResult.soldOnPage) balance = 0n;
              return sellOnPageResult;
            },
          }
        : {}),
    },
  );
  return { ctx, chainSold, pageCalls };
}
const waitHold = () => new Promise((r) => setTimeout(r, 5600));

test('FOMO „timed”: po czasie trzymania ZAWSZE sprzedaż na łańcuchu, także przy sellOnPage (strona zamyka Thesis — GMGN go chowa)', async () => {
  const { ctx, chainSold, pageCalls } = timedSetup({ status: 'ready', message: 'Po czasie trzymania sprzedałem pozycję na stronie fomo — wróciło ok. $11.60.', soldOnPage: true });
  ctx.auto.setConfig({ platforms: { fomo: { holdMode: 'timed', holdSeconds: 5, sellOnPage: true } } });
  await ctx.auto.setToken('TimedTok1');
  const r = await ctx.auto.publishOn('fomo', ctx.auto.target()!);
  assert.match(r.message, /Trzymam pozycję 5 s/);
  (ctx.auto as unknown as { history: unknown[] }).history.unshift(r);
  await waitHold();
  assert.deepEqual(pageCalls, [], 'strona fomo nie jest wołana');
  assert.deepEqual(chainSold, [1000n], 'sprzedaż na łańcuchu');
});

test('FOMO „timed” bez sprzedaży na stronie (przełącznik wyłączony) → łańcuch, strona nie wołana', async () => {
  const { ctx, chainSold, pageCalls } = timedSetup({ status: 'ready', message: 'x', soldOnPage: true });
  ctx.auto.setConfig({ platforms: { fomo: { holdMode: 'timed', holdSeconds: 5, sellOnPage: false } } });
  await ctx.auto.setToken('TimedTok3');
  const r = await ctx.auto.publishOn('fomo', ctx.auto.target()!);
  (ctx.auto as unknown as { history: unknown[] }).history.unshift(r);
  await waitHold();
  assert.deepEqual(pageCalls, []);
  assert.deepEqual(chainSold, [1000n]);
});

test('pump.fun na tokenie z BNB: pozycja kupiona przez bota z BNB — strona jej nie dokupuje, po calloucie sprzedana, po nieudanym od razu', async () => {
  let balance = 70n; // resztka sprzed calloutu zostaje
  const sold: bigint[] = [];
  const heldSeen: (bigint | null)[] = [];
  const prefundedSeen: (boolean | undefined)[] = [];
  const restored: (string | undefined)[] = [];
  let status: 'ready' | 'no_position' = 'ready';
  const ctx = setup(
    {
      activeSession: () => null,
      resolveToken: async (input) => ({ address: input, chain: 'bsc', symbol: 'BNBT', name: 'BnbTok' }),
      walletsFor: (p) => (p === 'pumpfun' ? [{ id: 5, address: 'P5', label: 'pump' }] : []),
      platformSell: {
        balanceRaw: async () => balance,
        sell: async (_w, _t, chain, amount) => {
          assert.equal(chain, 'bsc');
          sold.push(amount);
          balance -= amount;
          return '0xSELLSELLSELL';
        },
      },
    },
    {
      supports: (c) => c === 'solana' || c === 'bsc',
      pageBuys: true,
      botBuys: (c) => c === 'solana',
      fundWhenHolding: true,
      fundPlatformBuy: async (_id, _t, _cfg, heldRaw) => {
        heldSeen.push(heldRaw);
        balance += 500n; // zakup bota z portfela BNB
        return { prefunded: true, note: ' [z BNB]', restore: async (s) => (restored.push(s), s === 'ready' ? '' : ' [sprzedane od razu]') };
      },
      publish: async (_a, _s, _t, _c, opts) => {
        prefundedSeen.push(opts?.prefunded);
        return { status, message: 'wynik' };
      },
    },
  );
  await ctx.auto.setToken('0x1111111111111111111111111111111111111111');

  const r = await ctx.auto.publishOn('pumpfun', ctx.auto.target()!);
  assert.equal(r.status, 'ready', r.message);
  assert.deepEqual(heldSeen, [70n], 'saldo sprzed zakupu przekazane do przygotowania');
  assert.deepEqual(prefundedSeen, [true], 'strona wie, że pozycję kupił bot');
  assert.deepEqual(restored, ['ready']);
  assert.deepEqual(sold, [500n], 'sprzedany zakup bota, resztka zostaje');
  assert.equal(r.bought, true);
  assert.match(r.message, /\[z BNB\].*Sprzedałem tokeny kupione pod callout/);

  status = 'no_position';
  const r2 = await ctx.auto.publishOn('pumpfun', ctx.auto.target()!);
  assert.notEqual(r2.status, 'ready');
  assert.deepEqual(restored, ['ready', 'no_position'], 'nieudana próba: przygotowanie dostaje wynik (sprzedaż od razu)');
});
