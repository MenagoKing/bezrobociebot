// Testy silnika pisane pod dawne domyślne kwoty (transakcje $0,20–1,50, zaangażowanie $1,50). Od 11.12 domyślne są
// większe ($5–10 — stałe koszty poniżej ~1%); te testy sprawdzają logikę, nie wielkość transakcji, więc ustawiają
// dawne wartości jawnie.
import type { createApp } from '../src/app.ts';

export function useLegacySizing(ctx: ReturnType<typeof createApp>): void {
  ctx.settings.update('trading', { minTradeUsd: 0.2, maxTradeUsd: 1.5, fixedTradeUsd: 0.5, paperStartingCapitalUsd: 1.5 });
  ctx.settings.update('risk', { maxDeployedUsd: 1.5, maxSessionLossUsd: 0.5, maxCostsUsd: 0.6 });
}
