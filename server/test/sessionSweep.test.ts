import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sweepSessionToken } from '../src/services/sessionSweep.ts';

// Koniec sesji live: token sesji sprzedany ze wszystkich portfeli jej sieci, także spoza księgi (zakupy stron platform).
test('koniec sesji: sprzedaje całe saldo tokena sesji ze wszystkich portfeli tej sieci, pomija puste i inne sieci', async () => {
  const balances = new Map<number, bigint>([
    [1, 500n],
    [2, 0n],
    [3, 900n],
    [4, 700n],
  ]);
  const sold: [number, bigint][] = [];
  const r = await sweepSessionToken(
    {
      wallets: () => [
        { id: 1, kind: 'solana', address: 'A', label: 'pump1' },
        { id: 2, kind: 'solana', address: 'B', label: 'pusty' },
        { id: 3, kind: 'solana', address: 'C', label: 'fomo1' },
        { id: 4, kind: 'evm', address: '0xD', label: 'bnb' },
      ],
      seller: {
        balanceRaw: async (id) => balances.get(id) ?? 0n,
        sell: async (id, _t, _c, amount) => {
          if (id === 3) throw new Error('brak płynności');
          sold.push([id, amount]);
          return 'SIG' + id;
        },
      },
      isSolana: (c) => c === 'solana',
      sleep: async () => {},
    },
    { id: 9, chain: 'solana', tokenAddress: 'TOK' },
  );
  assert.deepEqual(sold, [[1, 500n]]);
  assert.deepEqual(r.sold.map((x) => x.label), ['pump1']);
  assert.deepEqual(r.failed.map((x) => [x.label, x.error]), [['fomo1', 'brak płynności']]);
});
