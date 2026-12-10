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
  // sizeMul od 1 do 5, cooldownMul od 1 do 0.1 (10x szybciej) — mocniej niż poprzednio (max 3x / min 0.2x), bo
  // sam sizeMul nie wystarczał: fanOutBuys i tak ścinał kwotę z powrotem do maxTradeUsd, więc cel 24h był
  // praktycznie nieosiągalny przy realnych, niskich limitach kwoty transakcji
  const sizeMul = 1 + 4 * Math.min(deficitRatio * 1.6, 1); // max 5x, już przy ~63% deficytu
  const cooldownMul = Math.max(0.1, 1 - deficitRatio * 1.4); // min 0.1x, już przy ~64% deficytu
  return { sizeMul, cooldownMul };
}
