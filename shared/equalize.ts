export interface TopUp {
  from: number;
  to: number;
  value: bigint;
}

/**
 * Doładowanie do równej kwoty: każdy portfel poniżej `target` dostaje brakującą resztę od portfela, który ma nadwyżkę.
 * Nadawca nigdy nie schodzi poniżej `target` (sam też ma móc handlować) i płaci opłatę. Braki mniejsze niż `minNeed`
 * są pomijane. `from`/`to` to indeksy w `balances`; `unfunded` — portfele, dla których zabrakło środków.
 */
export function planTopUp(balances: readonly bigint[], target: bigint, fee: bigint, minNeed: bigint): { transfers: TopUp[]; unfunded: number[] } {
  const spare = balances.map((b) => (b > target ? b - target : 0n));
  // najpierw najbiedniejsze
  const needy = balances.map((b, i) => ({ i, need: target - b })).filter((x) => x.need > 0n && x.need >= minNeed);
  needy.sort((a, b) => (a.need === b.need ? a.i - b.i : a.need > b.need ? -1 : 1));
  const transfers: TopUp[] = [];
  const unfunded: number[] = [];
  for (const { i, need } of needy) {
    let from = -1;
    spare.forEach((s, j) => {
      if (s >= need + fee && (from < 0 || s > spare[from]!)) from = j;
    });
    if (from < 0) {
      unfunded.push(i);
      continue;
    }
    spare[from]! -= need + fee;
    transfers.push({ from, to: i, value: need });
  }
  return { transfers, unfunded };
}
