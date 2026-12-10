import { RetryableError } from '../core/util.ts';
import { UncertainExecutionError } from '../execution/executor.ts';
import type { SolanaRpc } from './rpc.ts';

interface Waiter {
  lastValidBlockHeight: number;
  deadline: number;
  timeoutMs: number;
  /** ile kolejnych odczytów pod rząd potwierdziło „brak transakcji przy wygasłym blockhashu” (patrz niżej) */
  expiredReads: number;
  resolve: (signature: string) => void;
  reject: (err: Error) => void;
}

/**
 * Potwierdzanie wielu transakcji jednym, współdzielonym odpytywaniem sieci — zamiast każde zlecenie osobno
 * i co 1.5 s wołało `getSignatureStatus`, wszystkie aktualnie oczekujące podpisy idą w jednym `getSignatureStatuses`
 * na tick. Przy dziesiątkach portfeli handlujących naraz to jest N razy mniej zapytań do RPC niż osobne pętle.
 */
export class SignatureConfirmer {
  private rpc: SolanaRpc;
  private intervalMs: number;
  private waiters = new Map<string, Waiter>();
  private timer: NodeJS.Timeout | null = null;

  constructor(rpc: SolanaRpc, intervalMs = 1500) {
    this.rpc = rpc;
    this.intervalMs = intervalMs;
  }

  /** Czeka na potwierdzenie podpisu; semantyka błędów jak dawna pętla w JupiterExecutor (patrz tam, przed refaktorem). */
  confirm(signature: string, lastValidBlockHeight: number, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      this.waiters.set(signature, { lastValidBlockHeight, deadline: Date.now() + timeoutMs, timeoutMs, expiredReads: 0, resolve, reject });
      this.ensureTimer();
    });
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    this.timer = null;
    if (this.waiters.size === 0) return;

    // zlecenia, których termin właśnie minął — kończą się teraz, bez pytania sieci o nic nowego
    const now = Date.now();
    for (const [sig, w] of this.waiters) {
      if (now >= w.deadline) {
        this.waiters.delete(sig);
        w.reject(new UncertainExecutionError(`Brak potwierdzenia transakcji ${sig} w ${Math.round(w.timeoutMs / 1000)} s — sprawdź ją w eksploratorze`));
      }
    }
    if (this.waiters.size === 0) return;

    const signatures = [...this.waiters.keys()];
    let statuses: ({ confirmationStatus: string | null; err: unknown } | null)[] | null = null;
    try {
      statuses = await this.rpc.getSignatureStatuses(signatures);
    } catch {
      // błąd RPC (np. HTTP 429) to NIE jest „brak transakcji” — nie wolno z niego wnioskować o wygaśnięciu;
      // resetujemy liczniki tak jak dawna pętla robiła to dla pojedynczego zapytania
      for (const w of this.waiters.values()) w.expiredReads = 0;
    }

    const notFound: string[] = [];
    if (statuses) {
      signatures.forEach((sig, idx) => {
        const w = this.waiters.get(sig);
        if (!w) return; // już rozstrzygnięte (termin minął w tym samym ticku)
        const status = statuses![idx];
        if (status?.err) {
          this.waiters.delete(sig);
          w.reject(new Error(`Transakcja odrzucona przez sieć: ${JSON.stringify(status.err)}`));
          return;
        }
        if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
          this.waiters.delete(sig);
          w.resolve(sig);
          return;
        }
        if (status) {
          w.expiredReads = 0;
          return;
        }
        notFound.push(sig);
      });
    }

    if (notFound.length) {
      // transakcja nieznana sieci: sprawdzamy, czy jej blockhash już wygasł (dwa odczyty pod rząd — jeden mógłby
      // być przypadkiem, np. opóźniony węzeł RPC), jedno zapytanie o wysokość bloku dla wszystkich naraz
      const height = await this.rpc.getBlockHeight().catch(() => null);
      for (const sig of notFound) {
        const w = this.waiters.get(sig);
        if (!w) continue;
        if (height !== null && height > w.lastValidBlockHeight) {
          if (++w.expiredReads >= 2) {
            this.waiters.delete(sig);
            w.reject(new RetryableError('Transakcja wygasła przed potwierdzeniem'));
          }
        } else {
          w.expiredReads = 0;
        }
      }
    }

    if (this.waiters.size > 0) this.ensureTimer();
  }
}
