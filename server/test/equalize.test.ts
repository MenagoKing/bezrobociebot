import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planTopUp } from '../../shared/equalize.ts';

test('doładowanie: każdy pusty dostaje równą kwotę z portfeli z nadwyżką', () => {
  const { transfers, unfunded } = planTopUp([10_000n, 0n, 0n, 0n], 1_000n, 10n, 100n);
  assert.deepEqual(transfers, [1, 2, 3].map((to) => ({ from: 0, to, value: 1_000n })));
  assert.equal(unfunded.length, 0);
});

test('doładowanie: za mało środków — tylko pełne doładowania, reszta zgłoszona', () => {
  const { transfers, unfunded } = planTopUp([2_100n, 0n, 0n], 1_000n, 10n, 100n);
  assert.equal(transfers.length, 1);
  assert.equal(unfunded.length, 1);
});

test('doładowanie: nadawca nie schodzi poniżej kwoty, nikt nie przekracza celu', () => {
  let seed = 11;
  const rnd = () => (seed = (seed * 48271) % 2147483647);
  for (let run = 0; run < 500; run++) {
    const balances = Array.from({ length: 2 + (rnd() % 20) }, () => BigInt(rnd() % 2 ? rnd() % 500 : rnd() % 20_000));
    const { transfers } = planTopUp(balances, 1_000n, 10n, 100n);
    const after = [...balances];
    for (const t of transfers) {
      after[t.from]! -= t.value + 10n;
      after[t.to]! += t.value;
    }
    for (const t of transfers) {
      assert.ok(after[t.from]! >= 1_000n);
      assert.equal(after[t.to], 1_000n);
    }
    assert.equal(new Set(transfers.map((t) => t.to)).size, transfers.length);
  }
});
