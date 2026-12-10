import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createApp, stopServices } from '../src/app.ts';
import { base58Decode } from '../src/solana/base58.ts';
import { generateSolanaSecret, keypairFromSecret } from '../src/solana/keypair.ts';
import { SolanaRpc } from '../src/solana/rpc.ts';
import { TOKEN_PROGRAM_ID } from '../src/solana/tokenAccounts.ts';
import { associatedTokenAddress, isOnCurve, readMintInfo, readTokenBalances } from '../src/solana/tokenBalances.ts';

// Salda tokena wielu portfeli Solany jednym odczytem zbiorczym: adres konta tokena (ATA) liczony lokalnie,
// konta czytane przez getMultipleAccounts (po 100), zamiast getTokenAccountsByOwner osobno dla każdego portfela.

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MINT = USDC;

test('ATA: adres zgodny z łańcuchem (sprawdzony na mainnecie: portfel 5tzFki… / USDC)', () => {
  assert.equal(associatedTokenAddress('5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9', USDC, TOKEN_PROGRAM_ID), 'FzbcyEZ9m8xjtergWgWDq7mfPoHEbboBF791B6cTpzbq');
});

test('krzywa ed25519: klucze publiczne portfeli są na krzywej, adresy PDA poza nią', () => {
  for (let i = 0; i < 5; i++) assert.equal(isOnCurve(base58Decode(keypairFromSecret(generateSolanaSecret()).address)), true);
  assert.equal(isOnCurve(base58Decode('FzbcyEZ9m8xjtergWgWDq7mfPoHEbboBF791B6cTpzbq')), false);
});

/** Atrapa RPC: konto minta + konta tokena części portfeli; liczy wywołania metod. */
function fakeRpc(balances: Map<string, bigint>, opts: { wrongOwnerFor?: string } = {}) {
  const calls: { method: string; n: number }[] = [];
  const mintData = Buffer.alloc(82);
  mintData[44] = 6;
  const accounts = new Map<string, { owner: string; lamports: number; data: [string, string] }>();
  accounts.set(MINT, { owner: TOKEN_PROGRAM_ID, lamports: 1, data: [mintData.toString('base64'), 'base64'] });
  for (const [owner, raw] of balances) {
    const d = Buffer.alloc(165);
    Buffer.from(base58Decode(MINT)).copy(d, 0);
    Buffer.from(base58Decode(owner === opts.wrongOwnerFor ? MINT : owner)).copy(d, 32);
    d.writeBigUInt64LE(raw, 64);
    accounts.set(associatedTokenAddress(owner, MINT, TOKEN_PROGRAM_ID), { owner: TOKEN_PROGRAM_ID, lamports: 2_039_280, data: [d.toString('base64'), 'base64'] });
  }
  const rpc = new SolanaRpc(() => "http://127.0.0.1:9");
  (rpc as unknown as { call: (m: string, p: unknown[]) => Promise<unknown> }).call = async (method, params) => {
    const list = (params[0] as string[]) ?? [];
    calls.push({ method, n: list.length });
    if (method !== 'getMultipleAccounts') throw new Error(`nieoczekiwane zapytanie ${method}`);
    return { value: list.map((a) => accounts.get(a) ?? null) };
  };
  return { rpc, calls };
}

const owners = (n: number) => Array.from({ length: n }, () => keypairFromSecret(generateSolanaSecret()).address);

test('odczyt zbiorczy: saldo z konta tokena, brak konta = 0, obce konto = 0; 120 portfeli = 2 zapytania', async () => {
  const list = owners(120);
  const { rpc, calls } = fakeRpc(
    new Map([
      [list[0]!, 1_500_000n],
      [list[1]!, 42n],
      [list[2]!, 7_000_000n],
    ]),
    { wrongOwnerFor: list[2] },
  );
  const info = await readMintInfo(rpc, MINT);
  assert.deepEqual(info, { mint: MINT, program: TOKEN_PROGRAM_ID, decimals: 6 });
  calls.length = 0;
  const b = await readTokenBalances(rpc, list, info);
  assert.equal(b.get(list[0]!), 1.5);
  assert.equal(b.get(list[1]!), 0.000042);
  assert.equal(b.get(list[2]!), 0, 'konto z innym właścicielem nie jest liczone');
  assert.equal(b.get(list[3]!), 0, 'brak konta tokena = 0');
  assert.equal(b.size, 120);
  assert.deepEqual(calls, [
    { method: 'getMultipleAccounts', n: 100 },
    { method: 'getMultipleAccounts', n: 20 },
  ]);
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-tokbal-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
after(async () => {
  await stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('monitor portfeli: salda tokena 120 portfeli = mint + 2 zapytania, potem przerwa do kolejnej minuty', async () => {
  const list = owners(120);
  const { rpc, calls } = fakeRpc(new Map([[list[5]!, 3_000_000n]]));
  (ctx.wallet as unknown as { rpc: SolanaRpc }).rpc = rpc;
  const read = (ctx.wallet as unknown as { tokenBalances(m: string, o: string[]): Promise<Map<string, number> | undefined> }).tokenBalances.bind(ctx.wallet);
  const b = await read(MINT, list);
  assert.equal(b?.get(list[5]!), 3);
  assert.equal(calls.length, 3, `mint + 2 paczki po 100, było: ${JSON.stringify(calls)}`);
  assert.ok(calls.every((c) => c.method === 'getMultipleAccounts'), 'żadnego getTokenAccountsByOwner na portfel');
  assert.equal(await read(MINT, list), undefined, 'przed upływem minuty bez zapytań');
  assert.equal(calls.length, 3);
});
