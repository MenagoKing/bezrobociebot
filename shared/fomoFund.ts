// Plan dopełniania kont FOMO w BNB do progu publikacji. Czyste liczenie, bez wysyłania.

export interface FundTransfer {
  /** indeks źródła */
  from: number;
  /** indeks odbiorcy */
  to: number;
  value: bigint;
}

/**
 * Ile BNB brakuje kontu, żeby weszło do kolejki auto-calloutów FOMO (ten sam warunek co w server/src/app.ts):
 * Cash * 0,97 >= minimum zakupu ALBO Cash + (BNB − 0,003) w USD >= minimum * 1,15. `bufferUsd` — zapas na ruch kursu.
 */
export function fomoNeedBnb(bnb: number, cashUsd: number, price: number, buyMinUsd: number, bufferUsd = 0.15): number {
  if (cashUsd * 0.97 >= buyMinUsd) return 0;
  const threshold = buyMinUsd * 1.15;
  if (cashUsd + Math.max(0, (bnb - 0.003) * price) >= threshold) return 0;
  return (threshold - cashUsd + bufferUsd) / price + 0.003 - bnb;
}

/**
 * Najpierw najmniejsze braki (jak najwięcej kont dopełnionych). Konto dostaje całość albo nic. Płaci źródło, któremu
 * zostało najwięcej; jeden przelew najwyżej `maxSend`, każdy kosztuje źródło dodatkowo `fee`.
 */
export function planFund(spare: readonly bigint[], needs: readonly bigint[], fee: bigint, maxSend: bigint): { transfers: FundTransfer[]; unfunded: number[] } {
  let left = [...spare];
  const transfers: FundTransfer[] = [];
  const unfunded: number[] = [];
  const order = needs.map((need, to) => ({ need, to })).filter((x) => x.need > 0n).sort((a, b) => (a.need < b.need ? -1 : a.need > b.need ? 1 : a.to - b.to));
  for (const { need, to } of order) {
    const after = [...left];
    const mine: FundTransfer[] = [];
    let missing = need;
    while (missing > 0n) {
      let from = -1;
      for (let i = 0; i < after.length; i++) if (after[i]! > fee && (from < 0 || after[i]! > after[from]!)) from = i;
      if (from < 0) break;
      let value = after[from]! - fee;
      if (value > missing) value = missing;
      if (value > maxSend) value = maxSend;
      mine.push({ from, to, value });
      after[from] = after[from]! - value - fee;
      missing -= value;
    }
    if (missing > 0n) {
      unfunded.push(to);
      continue;
    }
    left = after;
    transfers.push(...mine);
  }
  return { transfers, unfunded };
}
