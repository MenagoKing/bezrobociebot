Fragment 1/15: Import celu wolumenu i pola BotEngine (odstęp, mnożnik celu wolumenu)
(server/src/engine/trading.ts, linie 14–14; server/src/engine/trading.ts, linie 1126–1130)

```ts
import { getVolumeTargetMultiplier, recordTrade } from './volumeTarget.ts';

// …

  private lastBuyAt: number | null = null;
  /** losowany odstęp między zakupami (gdy taktyka ma ustawiony zakres); przelosowywany po każdym zakupie */
  private activeCooldownSeconds = 0;
  /** mnożnik odstępu od ostatniego celu wolumenu (patrz volumeTarget.ts) — 1 gdy cel wyłączony/osiągnięty */
  private volumeTargetCooldownMul = 1;
```
