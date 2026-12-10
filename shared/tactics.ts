import type { TacticsConfig } from './types.ts';

/** Domyślne taktyki Playzone (serwer: wartości startowe; panel: zapas, gdy serwer jeszcze ich nie wysyła). */
export const DEFAULT_TACTICS: TacticsConfig = {
  // Kontra: kupuje, gdy rynek sprzedaje, sprzedaje, gdy rynek kupuje (liczy wszystkie transakcje); TP/SL wylicza bot na bieżąco (0 = dynamiczne)
  counterflow: {
    entryScenarios: [],
    exitOnScenarios: [],
    minConfidence: 0,
    minVolumeRatio: 0,
    minBuySellRatio: 0,
    takeProfitPct: 0,
    stopLossPct: 0,
    trailingStopPct: 0,
    minHoldSeconds: 10,
    maxHoldSeconds: 60,
    buyCooldownSeconds: 20,
    buyCooldownMaxSeconds: 20,
    entryMode: 'counterflow',
    flowMinTradeUsd: 1,
    flowWindowSeconds: 60,
    flowTriggerCount: 3,
    flowDominance: 1.5,
    flowDominanceMax: 1.5,
    flowQuietEnabled: true,
    flowQuietBelowTrades: 5,
    flowQuietMinTradeUsd: 0.2,
    flowQuietTriggerCount: 2,
    flowQuietWindowSeconds: 300,
    flowIdleEnabled: true,
    flowIdleSeconds: 120,
    volumeTargetEnabled: false,
    volumeTargetUsd: 100000,
    volumeTargetMaxSlippagePct: 0.5,
  },
};
