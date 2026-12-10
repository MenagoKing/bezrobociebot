import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fomoNeedBnb, planFund } from '../../shared/fomoFund.ts';

const ready = (bnb: number, cash: number) => cash * 0.97 >= 10 || cash + Math.max(0, (bnb - 0.003) * 440) >= 11.5;

test('fomoNeedBnb: po dopełnieniu konto spełnia próg kolejki, gotowe nie dostaje nic', () => {
  assert.equal(fomoNeedBnb(0, 10.4, 440, 10), 0);
  assert.equal(fomoNeedBnb(0.03, 0, 440, 10), 0);
  for (const [bnb, cash] of [[0.001, 0], [0.02, 0.5], [0, 6.27]] as const) {
    assert.ok(!ready(bnb, cash));
    assert.ok(ready(bnb + fomoNeedBnb(bnb, cash, 440, 10), cash));
  }
});

test('planFund: najmniejsze braki najpierw, całość albo nic, źródło nie schodzi poniżej zera', () => {
  const r = planFund([1000n, 500n], [900n, 100n, 700n, 0n], 10n, 400n);
  assert.deepEqual(r.unfunded, [0]);
  const got = (to: number) => r.transfers.filter((t) => t.to === to).reduce((a, t) => a + t.value, 0n);
  assert.deepEqual([got(0), got(1), got(2), got(3)], [0n, 100n, 700n, 0n]);
  assert.ok(r.transfers.every((t) => t.value > 0n && t.value <= 400n));
  [1000n, 500n].forEach((s, i) => assert.ok(r.transfers.filter((t) => t.from === i).reduce((a, t) => a + t.value + 10n, 0n) <= s));
});

test('planFund: brak źródeł — nic nie wysyłamy', () => {
  assert.deepEqual(planFund([], [100n], 10n, 400n), { transfers: [], unfunded: [0] });
});
