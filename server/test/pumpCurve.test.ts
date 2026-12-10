import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { TokenInfo } from '../../shared/types.ts';
import type { ChainRegistry } from '../src/chains/chainRegistry.ts';
import { LiveMarketProvider } from '../src/market/liveProvider.ts';
import { PUMP_PROGRAM, bondingCurveAddress, parseBondingCurve, parseMetaplexMetadata } from '../src/market/pumpCurve.ts';
import { WSOL_MINT } from '../src/market/provider.ts';
import { isOnCurve } from '../src/solana/pda.ts';
import { base58Decode } from '../src/solana/base58.ts';
import type { SolanaRpc } from '../src/solana/rpc.ts';
import { tokenHoldingsUsd } from '../src/services/pumpCalloutBrowser.ts';

// pary sprawdzone z DexScreener (pairAddress tokenów pump.fun = konto krzywej)
const MINT = 'H1rsqjxKYxLPhqtpq25pNYYKTBNqrWPt7GAaWfkFpump';
const CURVE = '2tHxP4SiAvHgFqx3kucshJyPSLCRarPmBZyK2byPhGrP';

test('adres krzywej pump.fun (PDA) zgadza się z adresem pary', () => {
  assert.equal(bondingCurveAddress(MINT), CURVE);
  assert.equal(bondingCurveAddress('6jha2YqzpRQ3B2TH377TvWVWMjH8jKDURMcXxaVnpump'), '7HSZ7iEwsMU6aqjgh8ucYYQwUjUcB25Lu6kpwygXPR6a');
  assert.equal(isOnCurve(base58Decode(CURVE)), false);
  // zwykły klucz publiczny portfela leży na krzywej
  assert.equal(isOnCurve(base58Decode('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM')), true);
});

function curveData(vToken: bigint, vSol: bigint, rToken: bigint, rSol: bigint, complete = false): Buffer {
  const b = Buffer.alloc(49 + 32);
  b.writeBigUInt64LE(vToken, 8);
  b.writeBigUInt64LE(vSol, 16);
  b.writeBigUInt64LE(rToken, 24);
  b.writeBigUInt64LE(rSol, 32);
  b.writeBigUInt64LE(1_000_000_000_000_000n, 40);
  b[48] = complete ? 1 : 0;
  return b;
}

test('parseBondingCurve: cena startowa ≈ 30 SOL / 1,073 mld tokenów', () => {
  const s = parseBondingCurve(curveData(1_073_000_000_000_000n, 30_000_000_000n, 793_100_000_000_000n, 0n))!;
  assert.ok(Math.abs(s.priceSol - 30 / 1_073_000_000) < 1e-15);
  assert.equal(s.liquiditySol, 0);
  assert.equal(s.supply, 1_000_000_000);
  assert.equal(s.complete, false);
});

test('parseMetaplexMetadata czyta nazwę i symbol', () => {
  const str = (s: string, pad: number) => {
    const b = Buffer.alloc(4 + pad);
    b.writeUInt32LE(pad, 0);
    b.write(s, 4, 'utf8');
    return b;
  };
  const data = Buffer.concat([Buffer.alloc(65), str('Moj Token', 32), str('MOJ', 10)]);
  assert.deepEqual(parseMetaplexMetadata(data), { name: 'Moj Token', symbol: 'MOJ' });
});

// --- fallback w LiveMarketProvider ---

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** DexScreener: zna tylko parę SOL/USDC (kurs SOL = 150 USD), świeżego tokena jeszcze nie. */
function mockDex() {
  globalThis.fetch = (async (url: string) => {
    const u = String(url);
    if (u.includes(`/tokens/${WSOL_MINT}`)) {
      return Response.json({ pairs: [{ chainId: 'solana', dexId: 'raydium', baseToken: { address: WSOL_MINT, symbol: 'SOL' }, quoteToken: { symbol: 'USDC' }, priceUsd: '150', liquidity: { usd: 1e7 } }] });
    }
    return Response.json({ pairs: null, pair: null });
  }) as typeof fetch;
}

function mockRpc(complete = false): SolanaRpc {
  const mintData = Buffer.alloc(82);
  mintData[44] = 6;
  return {
    getMultipleAccountsRaw: async (addrs: string[]) =>
      addrs.map((a) => {
        if (a === CURVE) return { owner: PUMP_PROGRAM, lamports: 1, data: curveData(1_000_000_000_000_000n, 32_000_000_000n, 720_000_000_000_000n, 2_000_000_000n, complete) };
        if (a === MINT) return { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', lamports: 1, data: mintData };
        return null;
      }),
    call: async () => ({ value: null }),
  } as unknown as SolanaRpc;
}

const chains = { nativeSymbol: () => 'SOL', evmConfig: () => undefined, enabledEvm: () => [] } as unknown as ChainRegistry;

test('resolveToken: token, którego nie ma na DexScreener, rozpoznany z krzywej pump.fun', async () => {
  mockDex();
  const live = new LiveMarketProvider(chains, mockRpc());
  const t = await live.resolveToken(MINT, 'solana');
  assert.equal(t.pairAddress, CURVE);
  assert.equal(t.dexId, 'pumpfun');
  assert.ok(Math.abs(t.priceSol - 32 / 1_000_000_000) < 1e-15);
  assert.ok(Math.abs(t.priceUsd - (32 / 1e9) * 150) < 1e-12);
  assert.equal(t.liquidityUsd, 2 * 2 * 150);
  assert.ok(Math.abs(t.marketCapUsd - 32 * 150) < 1e-6);

  const snap = await live.fetchSnapshot(t);
  assert.equal(snap.solUsd, 150);
  assert.ok(Math.abs(snap.priceSol - 32 / 1e9) < 1e-15);
});

test('resolveToken: bez RPC albo po migracji krzywej — dalej błąd "nie znaleziono"', async () => {
  mockDex();
  await assert.rejects(new LiveMarketProvider(chains).resolveToken(MINT, 'solana'), /Nie znaleziono tokena/);
  await assert.rejects(new LiveMarketProvider(chains, mockRpc(true)).resolveToken(MINT, 'solana'), /Nie znaleziono tokena/);
});

test('fetchSnapshot: tokeny spoza pump.fun nie dotykają RPC', async () => {
  mockDex();
  const rpc = { getMultipleAccountsRaw: async () => assert.fail('RPC nie powinno być wołane') } as unknown as SolanaRpc;
  const live = new LiveMarketProvider(chains, rpc);
  await assert.rejects(live.fetchSnapshot({ address: MINT, chain: 'solana', dexId: 'raydium', pairAddress: 'x' } as TokenInfo), /DexScreener/);
});

test('tokenHoldingsUsd: cena z krzywej, gdy DexScreener nie zna tokena', async () => {
  mockDex();
  const rpc = { getTokenBalance: async () => ({ raw: 0n, ui: 1000, decimals: 6 }) };
  assert.equal(await tokenHoldingsUsd(rpc, 'owner', MINT), null);
  assert.equal(await tokenHoldingsUsd(rpc, 'owner', MINT, async () => 0.002), 2);
});
