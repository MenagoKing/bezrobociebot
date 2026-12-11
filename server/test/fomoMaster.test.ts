import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { Vault } from '../src/security/vault.ts';
import { base58Decode, base58Encode } from '../src/solana/base58.ts';
import { generateSolanaSecret, keypairFromSecret } from '../src/solana/keypair.ts';
import { buildTx, FomoMasterWallet, MASTER_SECRET, usdcAta } from '../src/services/fomoMaster.ts';
import { USDC_MINT } from '../src/services/fomoUsdc.ts';

const kp = () => keypairFromSecret(generateSolanaSecret());
const BLOCKHASH = base58Encode(new Uint8Array(32).fill(7));

test('buildTx: płatnik pierwszy, dwa podpisy w nagłówku, podpisy pasują do wiadomości', () => {
  const payer = kp();
  const authority = kp();
  const dest = usdcAta(payer.address);
  const { base64, signature } = buildTx(
    [payer, authority],
    [
      {
        programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        keys: [
          { pubkey: usdcAta(authority.address), signer: false, writable: true },
          { pubkey: USDC_MINT, signer: false, writable: false },
          { pubkey: dest, signer: false, writable: true },
          { pubkey: authority.address, signer: true, writable: false },
        ],
        data: [12, 1, 0, 0, 0, 0, 0, 0, 0, 6],
      },
    ],
    BLOCKHASH,
  );
  const tx = Buffer.from(base64, 'base64');
  assert.equal(tx[0], 2, 'dwa podpisy');
  const msg = tx.subarray(1 + 128);
  assert.deepEqual([...msg.subarray(0, 3)], [2, 1, 2], 'nagłówek: 2 podpisy, 1 podpis tylko do odczytu, 2 klucze tylko do odczytu (mint, program)');
  const firstKey = base58Encode(msg.subarray(4, 36));
  assert.equal(firstKey, payer.address);
  assert.equal(base58Encode(msg.subarray(36, 68)), authority.address);
  assert.equal(signature, base58Encode(tx.subarray(1, 65)));
  const verify = (pub: string, sig: Buffer) =>
    crypto.verify(null, msg, crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(base58Decode(pub))]), format: 'der', type: 'spki' }), sig);
  assert.ok(verify(payer.address, tx.subarray(1, 65)));
  assert.ok(verify(authority.address, tx.subarray(65, 129)));
});

test('buildTx: odmawia, gdy instrukcja wymaga podpisu klucza, którego nie mamy', () => {
  const payer = kp();
  const other = kp();
  assert.throws(() => buildTx([payer], [{ programId: USDC_MINT, keys: [{ pubkey: other.address, signer: true, writable: false }], data: [] }], BLOCKHASH), /brak klucza/);
});

function fakeMaster(balances: Record<string, number>, required = 10.6, lamports: Record<string, number> = {}) {
  const secrets = new Map<string, string>();
  const vault = Vault.forTests(crypto.randomBytes(32));
  const wallets = [kp(), kp(), kp()].map((k, i) => ({ id: i + 1, address: k.address, label: `konto${i + 1}`, kp: k }));
  const sent: string[] = [];
  const raw = (addr: string) => BigInt(Math.round((balances[addr] ?? 0) * 1e6));
  const rpc = {
    getTokenBalance: async (owner: string) => ({ raw: raw(owner), ui: 0, decimals: 6 }),
    // domyślnie 0,005 SOL = dokładnie zapas konta (nic do zebrania); portfel główny 1 SOL
    getBalanceLamports: async (owner: string) => lamports[owner] ?? (wallets.some((w) => w.address === owner) ? 5_000_000 : 1e9),
    getTokenAccounts: async (owner: string) => (raw(owner) > 0n ? [{ address: usdcAta(owner), programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', lamports: 2_039_280, amountRaw: raw(owner) }] : []),
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 100 }),
    sendTransaction: async (b64: string) => {
      sent.push(b64);
      return 'sig';
    },
    getSignatureStatus: async () => ({ confirmationStatus: 'confirmed', err: null }),
    getBlockHeight: async () => 1,
  };
  const m = new FomoMasterWallet({
    vault,
    getSecret: (n) => secrets.get(n) ?? null,
    setSecret: (n, c) => void secrets.set(n, c),
    rpc: rpc as never,
    liveEnabled: true,
    fomoWallets: () => wallets.map(({ id, address, label }) => ({ id, address, label })),
    keypairFor: (id) => wallets.find((w) => w.id === id)!.kp,
    solUsd: () => 0,
    requiredPerWalletUsd: () => required,
    pollMs: 1,
  });
  return { m, wallets, sent, secrets, lamports };
}

test('portfel główny Solana: znacznik za małej sumy i równy podział USDC', async () => {
  const f = fakeMaster({});
  const { address } = f.m.generate();
  assert.ok(f.secrets.get(MASTER_SECRET) && !f.secrets.get(MASTER_SECRET)!.includes(address), 'klucz zapisany zaszyfrowany');
  assert.throws(() => f.m.generate(), /już istnieje/);

  // 3 konta po $5, master $0, kurs SOL nieznany = $15 → $5 na konto, potrzeba $10,60
  const b: Record<string, number> = {};
  const x = fakeMaster(b);
  x.m.generate();
  for (const w of x.wallets) b[w.address] = 5;
  const st0 = await x.m.status();
  assert.equal(st0.chain, 'sol');
  assert.ok(Math.abs(st0.totalUsdc - 15) < 1e-9);
  assert.ok(Math.abs(st0.perWalletUsd - 5) < 1e-9);
  assert.equal(st0.short, true);
  assert.ok(Math.abs(st0.shortfallUsd - (10.6 * 3 - 15)) < 1e-9);

  const b2: Record<string, number> = {};
  const ok = fakeMaster(b2);
  ok.m.generate();
  for (const w of ok.wallets) b2[w.address] = 12;
  assert.equal((await ok.m.status()).short, false);

  // rozdział: master $31 i 1 SOL → po $10,333333 i SOL na 3 konta, 3 transakcje
  const b3: Record<string, number> = {};
  const d = fakeMaster(b3);
  const ma = d.m.generate().address;
  b3[ma] = 31;
  const r = await d.m.distribute();
  assert.equal(r.done.length, 3);
  assert.equal(d.sent.length, 3);
  assert.ok(Math.abs(r.done[0]!.usdc - 10.333333) < 1e-6);
  assert.ok(r.done[0]!.native > 0.3 && r.done[0]!.native < 0.34, 'SOL po równo (minus opłaty i zapas)');
});

test('portfel główny Solana: zbieranie USDC i SOL ponad zapas, jedna transakcja na konto', async () => {
  const b4: Record<string, number> = {};
  const c = fakeMaster(b4);
  c.m.generate();
  b4[c.wallets[0]!.address] = 4; // samo USDC
  c.lamports[c.wallets[1]!.address] = 105_000_000; // samo SOL: 0,1 SOL ponad zapas
  // konto 3: nic ponad zapas
  const col = await c.m.collect();
  assert.equal(col.done.length, 2);
  assert.equal(col.skipped.length, 1);
  assert.equal(c.sent.length, 2);
  assert.equal(col.done[0]!.usdc, 4);
  assert.ok(Math.abs(col.done[1]!.native - 0.1) < 1e-9);

  // status z kursem: SOL ponad zapas liczy się do sumy
  const st = await c.m.status();
  assert.ok(st.totalNative > 0);
});
