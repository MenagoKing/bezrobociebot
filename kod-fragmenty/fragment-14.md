Fragment 14/15: Plik server/src/engine/volumeTarget.ts (cały)
(server/src/engine/volumeTarget.ts, linie 1–43)

```ts
import type { TacticSet } from '../../../shared/types.ts';

interface VolumeState {
  rollingVolume: number; // w USD z ostatnich 24h
  lastReset: number;
  transactions: { timestamp: number; volumeUsd: number }[];
}

const state = new Map<string, VolumeState>(); // klucz: token/para

export function recordTrade(token: string, volumeUsd: number) {
  const now = Date.now();
  let s = state.get(token);
  if (!s) {
    s = { rollingVolume: 0, lastReset: now, transactions: [] };
    state.set(token, s);
  }
  // usuwanie starszych niż 24h
  s.transactions = s.transactions.filter((t) => t.timestamp > now - 86_400_000);
  s.transactions.push({ timestamp: now, volumeUsd });
  s.rollingVolume = s.transactions.reduce((sum, t) => sum + t.volumeUsd, 0);
}

export function getRollingVolume(token: string): number {
  return state.get(token)?.rollingVolume ?? 0;
}

// Modyfikator decyzji - zwraca mnożnik dla wielkości zakupu i skrócenie odstępów
export function getVolumeTargetMultiplier(tactic: TacticSet, token: string): { sizeMul: number; cooldownMul: number } {
  const target = tactic.volumeTargetUsd ?? 0;
  if (!tactic.volumeTargetEnabled || target <= 0) return { sizeMul: 1, cooldownMul: 1 };

  const current = getRollingVolume(token);
  const remaining = target - current;
  if (remaining <= 0) return { sizeMul: 1, cooldownMul: 1 };

  // Im dalej od celu, tym agresywniej
  const deficitRatio = remaining / target;
  // sizeMul od 1 do 3, cooldownMul od 1 do 0.2 (5x szybciej)
  const sizeMul = 1 + 2 * Math.min(deficitRatio * 2, 1); // max 3x
  const cooldownMul = Math.max(0.2, 1 - deficitRatio * 1.5); // min 0.2x
  return { sizeMul, cooldownMul };
}
```
