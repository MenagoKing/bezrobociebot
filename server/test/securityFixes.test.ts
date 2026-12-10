import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { AccountInfo, EvmPrivateRpcInfo } from '../../shared/types.ts';
import { buildServer } from '../src/api/server.ts';
import { createApp, stopServices } from '../src/app.ts';
import { DEFAULT_SETTINGS } from '../src/config/schema.ts';
import { redactUrls, sanitize } from '../src/core/logger.ts';
import { looksLikePrivateRpc } from '../src/evm/evmClients.ts';

// Usuwanie botów bez pomyłki portfela, prywatne RPC EVM w sejfie, wycinanie kluczy API z logów.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-sec-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
// trasy kont odświeżają saldo w tle (zapytania RPC) — w teście bez sieci i bez pracy po zamknięciu bazy
(ctx.wallet as unknown as { refresh: () => Promise<void> }).refresh = async () => undefined;
const appP = buildServer(ctx);
after(async () => {
  await (await appP).close();
  await stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const headers = { 'x-requested-with': 'soldesk' };
const ALCHEMY = 'https://robinhood-mainnet.g.alchemy.com/v2/alch_TESTkey1234567890abcd';

test('usunięcie aktywnego bota: nieaktualny adres → odmowa, klucz nowego bota zostaje', async () => {
  const app = await appP;
  const gen = await app.inject({ method: 'POST', url: '/api/account/generate-wallet', headers, payload: { kind: 'solana' } });
  assert.equal(gen.statusCode, 200, gen.body);
  const first = gen.json<{ address: string }>().address;
  // zmiana aktywnego bota (stary trafia do archiwum) — tak jak zaznaczenie A, a potem utworzenie bota B
  const ch = await app.inject({ method: 'POST', url: '/api/account/change-wallet', headers, payload: { kind: 'solana', source: 'generate' } });
  assert.equal(ch.statusCode, 200, ch.body);
  const second = ch.json<{ account: AccountInfo }>().account.walletAddress;
  assert.notEqual(second, first);

  const stale = await app.inject({ method: 'POST', url: '/api/account/secrets/wallet_private_key/delete', headers, payload: { expectAddress: first } });
  assert.equal(stale.statusCode, 409);
  assert.ok(ctx.account.hasKeypair(), 'klucz aktywnego bota nie może zniknąć');
  assert.equal(ctx.account.get().walletAddress, second);

  const ok = await app.inject({ method: 'POST', url: '/api/account/secrets/wallet_private_key/delete', headers, payload: { expectAddress: second } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ctx.account.hasKeypair(), false);
});

test('prywatny RPC EVM: zapis w sejfie, panel widzi tylko hosta, klienci go używają', async () => {
  const app = await appP;
  const put = await app.inject({ method: 'PUT', url: '/api/evm/private-rpc/robinhood', headers, payload: { url: ALCHEMY } });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(
    put.json<EvmPrivateRpcInfo[]>().map((p) => [p.chain, p.host]),
    [['robinhood', 'robinhood-mainnet.g.alchemy.com']],
  );
  assert.ok(!put.body.includes('alch_TESTkey'), 'odpowiedź nie zawiera klucza');

  // ani ustawienia, ani zapis w bazie nie zawierają klucza jawnym tekstem
  const settings = await app.inject({ method: 'GET', url: '/api/settings' });
  assert.ok(!settings.body.includes('alch_TESTkey'));
  const blob = ctx.repo.getSecret('evm_rpc:robinhood');
  assert.ok(blob && !blob.includes('alch_TESTkey'));

  assert.equal(ctx.account.evmRpcUrl('robinhood'), ALCHEMY);
  assert.equal(ctx.evmClients.usesPrivateRpc('robinhood'), true);
  assert.equal(ctx.evmClients.usesPrivateRpc('base'), false);

  // zarejestrowany sekret znika z logów i komunikatów błędów
  const viemLike = `HTTP request failed.\nURL: ${ALCHEMY}\nRequest body: {"method":"eth_chainId"}`;
  assert.ok(!sanitize(viemLike).includes('alch_TESTkey'));
  assert.ok(!redactUrls(JSON.stringify({ msg: viemLike })).includes('alch_TESTkey'));

  const insecure = await app.inject({ method: 'PUT', url: '/api/evm/private-rpc/robinhood', headers, payload: { url: 'http://example.com/v2/abc' } });
  assert.equal(insecure.statusCode, 400);

  const del = await app.inject({ method: 'POST', url: '/api/evm/private-rpc/robinhood/delete', headers });
  assert.deepEqual(del.json(), []);
  assert.equal(ctx.evmClients.usesPrivateRpc('robinhood'), false);
});

test('ustawienia EVM odrzucają adres RPC z kluczem API (ma osobne, szyfrowane pole)', async () => {
  const app = await appP;
  const evm = structuredClone(DEFAULT_SETTINGS.evm);
  evm.chains[0]!.rpcUrl = ALCHEMY;
  const res = await app.inject({ method: 'PUT', url: '/api/settings/evm', headers, payload: evm });
  assert.equal(res.statusCode, 400);
  assert.match(res.json<{ error: string }>().error, /Prywatny RPC/);
});

test('migracja: jawny adres z kluczem w ustawieniach trafia do sejfu, w ustawieniach wraca publiczny RPC', () => {
  const evm = structuredClone(DEFAULT_SETTINGS.evm);
  const rh = evm.chains.find((c) => c.key === 'robinhood')!;
  rh.rpcUrl = ALCHEMY;
  ctx.settings.update('evm', evm); // tak zapisywały starsze wersje (z pominięciem trasy API)
  ctx.account.migratePlaintextEvmRpc();
  const after = ctx.settings.get().evm.chains.find((c) => c.key === 'robinhood')!;
  assert.equal(after.rpcUrl, DEFAULT_SETTINGS.evm.chains.find((c) => c.key === 'robinhood')!.rpcUrl);
  assert.equal(ctx.account.evmRpcUrl('robinhood'), ALCHEMY);
  // drugi start nic już nie zmienia
  ctx.account.migratePlaintextEvmRpc();
  assert.equal(ctx.account.evmRpcUrl('robinhood'), ALCHEMY);
  ctx.account.deleteEvmRpcUrl('robinhood');
});

test('wykrywanie prywatnych RPC i wycinanie nieznanych kluczy z logów', () => {
  for (const c of DEFAULT_SETTINGS.evm.chains) assert.equal(looksLikePrivateRpc(c.rpcUrl), false, c.rpcUrl);
  assert.equal(looksLikePrivateRpc(ALCHEMY), true);
  assert.equal(looksLikePrivateRpc('https://mainnet.infura.io/v3/0123456789abcdef0123456789abcdef'), true);
  assert.equal(looksLikePrivateRpc('https://lb.drpc.org/ogrpc?network=base&dkey=abc'), true);

  const infura = redactUrls('błąd https://mainnet.infura.io/v3/0123456789abcdef0123456789abcdef koniec');
  assert.ok(!infura.includes('0123456789abcdef0123'));
  const qn = redactUrls('https://quiet-wild-hill.quiknode.pro/0f1e2d3c4b5a69788796a5b4c3d2e1f0aabbccdd/');
  assert.ok(!qn.includes('0f1e2d3c4b5a6978'));
  assert.ok(!redactUrls('https://svc.example.com/rpc?apiKey=SECRET123&x=1').includes('SECRET123'));

  // podpisy transakcji, adresy i zwykłe adresy API zostają nietknięte
  const sig = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
  const gecko = 'https://api.geckoterminal.com/api/v2/networks/solana/pools/7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr/trades';
  assert.equal(redactUrls(`tx ${sig} ${gecko}`), `tx ${sig} ${gecko}`);
});
