import type { SessionRecord } from '../../../shared/types.ts';
import { logger } from '../core/logger.ts';
import type { PlatformSeller } from './calloutPositionGuard.ts';

// Po końcu sesji live: token sesji sprzedany ze WSZYSTKICH portfeli handlowych jej sieci — także z tych, na których
// pozycję kupiła sama strona platformy przy calloucie (pump.fun „kup za”, FOMO, wymiana międzyłańcuchowa) i których
// księga sesji nie zna. Wcześniej po zakończeniu sesji wiele kont pump.fun zostawało z otwartą, niezależną pozycją.

/** przerwa między sprzedażami — limity zapytań Jupitera / LI.FI i węzłów RPC */
export const SWEEP_GAP_MS = 2_500;

export interface SweepDeps {
  wallets: () => { id: number; kind: 'solana' | 'evm'; address: string; label: string }[];
  seller: PlatformSeller;
  isSolana: (chain: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

export interface SweepResult {
  sold: { walletId: number; label: string; tx: string }[];
  failed: { walletId: number; label: string; error: string }[];
}

export async function sweepSessionToken(d: SweepDeps, session: Pick<SessionRecord, 'id' | 'chain' | 'tokenAddress'>): Promise<SweepResult> {
  const kind = d.isSolana(session.chain) ? 'solana' : 'evm';
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const out: SweepResult = { sold: [], failed: [] };
  for (const w of d.wallets().filter((x) => x.kind === kind)) {
    let raw: bigint | null = null;
    try {
      raw = await d.seller.balanceRaw(w.id, session.tokenAddress, session.chain);
    } catch (err) {
      out.failed.push({ walletId: w.id, label: w.label, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (!raw || raw <= 0n) continue;
    try {
      const tx = await d.seller.sell(w.id, session.tokenAddress, session.chain, raw);
      out.sold.push({ walletId: w.id, label: w.label, tx });
    } catch (err) {
      out.failed.push({ walletId: w.id, label: w.label, error: err instanceof Error ? err.message : String(err) });
    }
    await sleep(SWEEP_GAP_MS);
  }
  logger.info({ sessionId: session.id, sold: out.sold.length, failed: out.failed.length }, 'koniec sesji: sprzedaż pozostałych pozycji na wszystkich portfelach');
  for (const f of out.failed) logger.warn({ sessionId: session.id, walletId: f.walletId, err: f.error }, `koniec sesji: nie sprzedano tokena z ${f.label}`);
  return out;
}
