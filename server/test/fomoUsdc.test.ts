import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WSOL_MINT } from '../src/market/provider.ts';
import { FomoUsdcSwapper, MIN_SWAP_LAMPORTS, USDC_MINT, USDC_SWAP_SLIPPAGE_BPS, swapAmountLamports, usdcReceived, type FomoUsdcDeps } from '../src/services/fomoUsdc.ts';
import type { ParsedTransaction } from '../src/solana/rpc.ts';

// „Cash” konta FOMO = USDC na adresie Solany; portfele FOMO to te same adresy — SOL zamieniamy na USDC (bez prawdziwej sieci).

const OWNER = '6QA4HpRWV2pWoJtx7hx8Xyw8smoPAYYTf2Ke3WdDqK3t';
const tb = (mint: string, owner: string, amount: string) => ({ accountIndex: 1, mint, owner, uiTokenAmount: { amount, decimals: 6, uiAmount: Number(amount) / 1e6, uiAmountString: '' } });
const txWithUsdc = (pre: string | null, post: string): ParsedTransaction =>
  ({
    slot: 1,
    blockTime: null,
    meta: { err: null, fee: 5000, preBalances: [], postBalances: [], preTokenBalances: pre ? [tb(USDC_MINT, OWNER, pre)] : [], postTokenBalances: [tb(USDC_MINT, OWNER, post), tb(USDC_MINT, 'inny', '999000000')] },
    transaction: { message: { accountKeys: [OWNER] } },
  }) as unknown as ParsedTransaction;

test('kwota zamiany: wszystko ponad zapas; za mało → 0', () => {
  assert.equal(swapAmountLamports(60_000_000n, 10_000_000n), 50_000_000n);
  assert.equal(swapAmountLamports(10_000_000n + MIN_SWAP_LAMPORTS, 10_000_000n), MIN_SWAP_LAMPORTS);
  assert.equal(swapAmountLamports(10_000_000n + MIN_SWAP_LAMPORTS - 1n, 10_000_000n), 0n);
  assert.equal(swapAmountLamports(5_000_000n, 10_000_000n), 0n);
});

test('USDC z transakcji: tylko własne konto tokena, nowe konto (bez stanu przed) też', () => {
  assert.equal(usdcReceived(txWithUsdc('1000000', '4000000'), OWNER), 3);
  assert.equal(usdcReceived(txWithUsdc(null, '2500000'), OWNER), 2.5);
});

function deps(over: Partial<FomoUsdcDeps> = {}): FomoUsdcDeps & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    liveEnabled: true,
    liveSessionActive: () => false,
    findWallet: (id) => (id === 1 ? { id: 1, kind: 'solana', address: OWNER, label: 'just4funnn67', source: 'fomo' } : id === 2 ? { id: 2, kind: 'solana', address: 'x', label: 'pump', source: 'pumpfun' } : null),
    balanceLamports: async () => 60_000_000,
    swap: async (...args) => {
      calls.push(args);
      return { signature: 'SIG', owner: OWNER, tx: txWithUsdc(null, '2950000') };
    },
    ...over,
  };
}

test('zamiana: SOL ponad zapas → USDC, wąski poślizg, wynik z transakcji', async () => {
  const d = deps();
  const r = await new FomoUsdcSwapper(d).swapWallet(1, 0.01);
  assert.equal(r.status, 'done');
  assert.equal(r.solIn, 0.05);
  assert.equal(r.usdcOut, 2.95);
  assert.deepEqual(d.calls, [[1, WSOL_MINT, USDC_MINT, 50_000_000n, USDC_SWAP_SLIPPAGE_BPS]]);
});

test('zamiana: za mało SOL → pominięte, bez transakcji', async () => {
  const d = deps({ balanceLamports: async () => 11_000_000 });
  const r = await new FomoUsdcSwapper(d).swapWallet(1, 0.01);
  assert.equal(r.status, 'skipped');
  assert.equal(d.calls.length, 0);
});

test('zamiana: blokady — live wyłączony, sesja live, nie FOMO, za mały zapas, brak portfela', async () => {
  await assert.rejects(new FomoUsdcSwapper(deps({ liveEnabled: false })).swapWallet(1, 0.01), /LIVE_TRADING_ENABLED/);
  await assert.rejects(new FomoUsdcSwapper(deps({ liveSessionActive: () => true })).swapWallet(1, 0.01), /sesję live/);
  await assert.rejects(new FomoUsdcSwapper(deps()).swapWallet(2, 0.01), /tylko dla portfeli Solany kont FOMO/);
  await assert.rejects(new FomoUsdcSwapper(deps()).swapWallet(1, 0.001), /co najmniej/);
  await assert.rejects(new FomoUsdcSwapper(deps()).swapWallet(9, 0.01), /Nie ma takiego portfela/);
});

test('zamiana: dwie naraz → druga odrzucona', async () => {
  let release!: () => void;
  const d = deps({ balanceLamports: () => new Promise((r) => (release = () => r(60_000_000))) });
  const s = new FomoUsdcSwapper(d);
  const first = s.swapWallet(1, 0.01);
  await assert.rejects(s.swapWallet(1, 0.01), /Trwa już inna zamiana/);
  release();
  assert.equal((await first).status, 'done');
});

test('pod callout FOMO: SOL → USDC tylko tyle, ile brakuje na zakup; po calloucie reszta dodanego USDC wraca na SOL', async () => {
  let usdc = 2_000_000n; // 2 USDC cash
  const swaps: [string, string, bigint][] = [];
  const d = deps({
    cashWalletFor: (id) => (id === 1 || id === 9 ? { id: 1, address: OWNER, label: 'just4funnn67' } : null),
    usdcBalanceRaw: async () => usdc,
    solUsd: () => 100,
    balanceLamports: async () => 500_000_000, // 0,5 SOL
    swap: async (_id, input, output, amount) => {
      swaps.push([input === WSOL_MINT ? 'SOL' : 'USDC', output === WSOL_MINT ? 'SOL' : 'USDC', amount]);
      if (input === WSOL_MINT) {
        const got = (amount * 100n) / 1000n; // lamporty × 100 USD / 1e9 SOL → mikro-USDC
        usdc += got;
        return { signature: 'S1', owner: OWNER, tx: txWithUsdc(String(usdc - got), String(usdc)) };
      }
      usdc -= amount;
      return { signature: 'S2', owner: OWNER, tx: txWithUsdc(String(usdc + amount), String(usdc)) };
    },
  });
  const sw = new FomoUsdcSwapper(d);
  // zakup za 12 USD: potrzeba 12 × 1,06 = 12,72 USDC, jest 2 → brakuje 10,72 USDC ≈ 0,1083 SOL (z 1% zapasu)
  const f = await sw.fundBuy(9, 12); // portfel BNB konta → cash na jego portfelu Solany
  assert.ok(f);
  assert.equal(swaps.length, 1);
  assert.equal(swaps[0]![0], 'SOL');
  assert.equal(swaps[0]![2], 108_272_000n);
  assert.match(f.note, /Zamieniłem 0\.1083 SOL na 10\.83 USDC pod zakup w FOMO\./);
  // FOMO wydaje 12 USDC na pozycję
  usdc -= 12_000_000n;
  const back = await f.restore();
  assert.deepEqual(swaps[1], ['USDC', 'SOL', 827_200n], 'wraca tylko niewydana część dodanego USDC');
  assert.match(back, /Resztę 0\.83 USDC zamieniłem z powrotem na SOL\./);

  // cash wystarcza — nic nie zamienia
  usdc = 20_000_000n;
  assert.equal(await sw.fundBuy(1, 12), null);
  assert.equal(swaps.length, 2);
  // za mało SOL — dopisek, bez zamiany
  usdc = 0n;
  const poor = await new FomoUsdcSwapper({ ...d, balanceLamports: async () => 20_000_000 }).fundBuy(1, 12);
  // 0,02 SOL ≈ $2 przy kursie $100; zakup $12 → 12,72 USDC ≈ 0,1285 SOL + 0,01 SOL na opłaty
  assert.equal(poor!.note, ' Na koncie jest 0.0200 SOL (≈ $2.00) — za mało na zakup za $12.00 w FOMO (z opłatami potrzeba ok. 0.1385 SOL ≈ $13.85). Doładuj konto o ok. 0.1185 SOL.');
  assert.equal(swaps.length, 2);
  // portfel spoza FOMO albo handel live wyłączony — nic
  assert.equal(await sw.fundBuy(2, 12), null);
  assert.equal(await new FomoUsdcSwapper({ ...d, liveEnabled: false }).fundBuy(1, 12), null);
});
