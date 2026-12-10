import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_START_LIMIT, withStartSlot } from '../src/services/pumpCalloutBrowser.ts';
import { sleep } from '../src/core/util.ts';

// Po restarcie serwera kilkadziesiąt kont startuje w tle — naraz najwyżej BACKGROUND_START_LIMIT przeglądarek.
test('kolejka startów: najwyżej BACKGROUND_START_LIMIT naraz, wszystkie starty się kończą, błąd zwalnia miejsce', async () => {
  let now = 0;
  let peak = 0;
  const start = (i: number) =>
    withStartSlot(async () => {
      now++;
      peak = Math.max(peak, now);
      await sleep(20);
      now--;
      if (i === 3) throw new Error('nieudany start');
      return i;
    });
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => start(i)));
  assert.equal(peak, BACKGROUND_START_LIMIT);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 11);
  assert.equal(results[3]!.status, 'rejected');
  assert.equal(await start(99), 99, 'po błędzie kolejka dalej działa');
});
