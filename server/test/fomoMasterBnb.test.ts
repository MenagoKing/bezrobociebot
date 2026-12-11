import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Vault } from '../src/security/vault.ts';
import { FomoMasterBnb, MASTER_BNB_SECRET } from '../src/services/fomoMasterBnb.ts';

const E = 10n ** 18n;
const GAS_PRICE = 1_000_000_000n; // 1 gwei → opłata 21000 × 1 gwei × 1,3 = 0,0000273 BNB
const GP = (GAS_PRICE * 13n) / 10n; // cena gazu z zapasem, którą liczy master
const FEE = 21_000n * GAS_PRICE; // faktyczny koszt w fałszywej sieci
const KEEP = 2n * 10n ** 15n; // 0,002 BNB

function fake(opts: { blocked?: string } = {}) {
  const secrets = new Map<string, string>();
  const wallets = [0, 1, 2].map((i) => {
    const acc = privateKeyToAccount(generatePrivateKey());
    return { id: i + 1, address: acc.address, label: `konto${i + 1}`, acc };
  });
  const bal = new Map<string, bigint>();
  const usdc = new Map<string, bigint>();
  const sent: { from: string; to: string; wei: bigint }[] = [];
  const m = new FomoMasterBnb({
    vault: Vault.forTests(crypto.randomBytes(32)),
    getSecret: (n) => secrets.get(n) ?? null,
    setSecret: (n, c) => void secrets.set(n, c),
    liveEnabled: true,
    fomoWallets: () => wallets.map(({ id, address, label }) => ({ id, address, label })),
    accountFor: (id) => wallets.find((w) => w.id === id)!.acc,
    balanceWei: async (a) => bal.get(a.toLowerCase()) ?? 0n,
    usdcWei: async (a) => usdc.get(a.toLowerCase()) ?? 0n,
    gasPriceWei: async () => GAS_PRICE,
    sendNative: async (from, to, wei) => {
      const f = from.address.toLowerCase();
      bal.set(f, (bal.get(f) ?? 0n) - wei - FEE);
      bal.set(to.toLowerCase(), (bal.get(to.toLowerCase()) ?? 0n) + wei);
      sent.push({ from: from.address, to, wei });
      return '0xhash';
    },
    sendUsdc: async (from, to, wei) => {
      const f = from.address.toLowerCase();
      usdc.set(f, (usdc.get(f) ?? 0n) - wei);
      usdc.set(to.toLowerCase(), (usdc.get(to.toLowerCase()) ?? 0n) + wei);
      bal.set(f, (bal.get(f) ?? 0n) - 70_000n * GAS_PRICE);
      sent.push({ from: from.address, to, wei: -wei });
      return '0xusdc';
    },
    bnbUsd: async () => 600,
    keepOnWalletWei: () => KEEP,
    requiredPerWalletUsd: () => 11.45,
    blocked: () => opts.blocked ?? null,
  });
  return { m, wallets, bal, usdc, sent, secrets };
}

test('portfel główny BNB: generowanie raz, klucz zaszyfrowany', () => {
  const f = fake();
  const { address } = f.m.generate();
  assert.match(address, /^0x[0-9a-fA-F]{40}$/);
  assert.ok(!f.secrets.get(MASTER_BNB_SECRET)!.includes(address.slice(2)));
  assert.match(f.m.reveal(), /^0x[0-9a-f]{64}$/);
  assert.throws(() => f.m.generate(), /już istnieje/);
});

test('portfel główny BNB: zbieranie USDC i BNB, zapas na gaz zostaje, konta bez nadwyżki pominięte', async () => {
  const f = fake();
  const master = f.m.generate().address.toLowerCase();
  f.bal.set(f.wallets[0]!.address.toLowerCase(), E / 100n); // 0,01 BNB
  f.bal.set(f.wallets[1]!.address.toLowerCase(), KEEP); // tylko zapas
  f.bal.set(f.wallets[2]!.address.toLowerCase(), E / 50n); // 0,02 BNB
  f.usdc.set(f.wallets[1]!.address.toLowerCase(), 0n);
  f.usdc.set(f.wallets[0]!.address.toLowerCase(), 5n * E); // $5 USDC
  const r = await f.m.collect();
  assert.equal(r.done.length, 2);
  assert.equal(f.usdc.get(master), 5n * E);
  assert.equal(r.skipped.length, 1);
  // na koncie zostaje zapas + różnica między gazem z zapasem a faktycznym
  assert.equal(f.bal.get(f.wallets[0]!.address.toLowerCase()), KEEP + 21_000n * GP - FEE);
  assert.ok(f.bal.get(master)! > 0n);
});

test('portfel główny BNB: równy podział i znacznik za małej sumy', async () => {
  const f = fake();
  const master = f.m.generate().address.toLowerCase();
  f.bal.set(master, E / 10n); // 0,1 BNB = $60 na 3 konta = $20 na konto
  let st = await f.m.status();
  assert.equal(st.short, false);
  f.usdc.set(master, 30n * E); // $30 USDC
  const r = await f.m.distribute();
  assert.equal(r.done.length, 3);
  assert.ok(r.done.every((x) => x.usdc === 10), 'USDC po równo');
  const each = r.done[0]!.native;
  assert.ok(each > 0 && r.done.every((x) => x.native === each), 'BNB po równo');
  assert.ok(f.bal.get(master)! >= 0n, 'master nie schodzi poniżej zera');

  const g = fake();
  const m2 = g.m.generate().address.toLowerCase();
  g.bal.set(m2, E / 100n); // 0,01 BNB ≈ $6 na 3 konta — za mało
  st = await g.m.status();
  assert.equal(st.chain, 'bnb');
  assert.equal(st.short, true);
  assert.ok(st.shortfallUsd > 0);
  g.usdc.set(m2, 40n * E); // + $40 USDC → wystarczy
  assert.equal((await g.m.status()).short, false);
});

test('portfel główny BNB: blokada (sesja live / publikacja) — nic nie jest wysyłane', async () => {
  const f = fake({ blocked: 'trwa sesja live na BNB' });
  f.m.generate();
  await assert.rejects(() => f.m.collect(), /trwa sesja live/);
  assert.equal(f.sent.length, 0);
});
