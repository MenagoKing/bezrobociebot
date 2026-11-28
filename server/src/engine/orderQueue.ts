import { MAIN_WALLET_ID, type Order, type OrderSide, type SessionRecord } from '../../../shared/types.ts';
import type { SettingsService } from '../config/settingsService.ts';
import type { ErrorMonitor } from '../core/errorMonitor.ts';
import type { EventBus } from '../core/eventBus.ts';
import { RetryableError, errorMessage, sleep } from '../core/util.ts';
import type { Repository } from '../db/repository.ts';
import type { Executor, Fill } from '../execution/executor.ts';
import type { MarketService } from '../market/marketService.ts';
import type { Ledger, LedgerResult } from './ledger.ts';

const EXECUTABLE_SESSION = new Set(['running', 'paused', 'stopping']);
/** Ile zleceń naraz (różne portfele) może wykonywać się równolegle — ochrona przed zalaniem RPC przy wielu portfelach. */
const MAX_CONCURRENT_ORDERS = 10;

export interface OrderQueueDeps {
  repo: Repository;
  bus: EventBus;
  errors: ErrorMonitor;
  settings: SettingsService;
  ledger: Ledger;
  market: MarketService;
  getExecutor: (session: SessionRecord) => Executor;
}

/**
 * Trwała kolejka zleceń: zapis w bazie, wykonanie równoległe między portfelami (różne portfele naraz —
 * do MAX_CONCURRENT_ORDERS jednocześnie), ale szeregowe na tym samym portfelu (brak wyścigów sald),
 * ponawianie z wykładniczym odstępem, priorytety (likwidacja awaryjna przed resztą).
 */
export class OrderQueue {
  private dispatching = false;
  /** Portfele z aktualnie wykonywanym zleceniem (`sessionId:walletId`) — tyle blokuje równoległość, nic więcej. */
  private busy = new Set<string>();
  private wakeTimer: NodeJS.Timeout | null = null;
  private d: OrderQueueDeps;

  private key(sessionId: number, walletId: number): string {
    return `${sessionId}:${walletId}`;
  }

  constructor(deps: OrderQueueDeps) {
    this.d = deps;
  }

  /**
   * Kupno: `walletId` wskazuje portfel, z którego kupić (domyślnie główny).
   * Sprzedaż: portfel zawsze wynika z pozycji — tokeny są na portfelu, który ją otworzył.
   */
  enqueue(o: {
    sessionId: number;
    side: OrderSide;
    walletId?: number;
    valueSol?: number | null;
    positionId?: number | null;
    reason: string;
    priority?: number;
    /** Opóźnia start wykonania (nie samo zapisanie) — do rozkładania wachlarza zakupów na kilku portfelach w czasie. */
    notBeforeMs?: number;
  }): Order {
    let walletId = o.walletId ?? MAIN_WALLET_ID;
    if (o.side === 'sell' && o.positionId) {
      const dup = this.d.repo
        .listOrders({ sessionId: o.sessionId, statuses: ['pending', 'executing'] })
        .find((x) => x.side === 'sell' && x.positionId === o.positionId);
      if (dup) return dup;
      walletId = this.d.repo.getPosition(o.positionId)?.walletId ?? walletId;
    }
    const order = this.d.repo.createOrder({
      sessionId: o.sessionId,
      walletId,
      side: o.side,
      valueSol: o.valueSol ?? null,
      positionId: o.positionId ?? null,
      reason: o.reason,
      priority: o.priority,
      notBeforeMs: o.notBeforeMs,
    });
    this.d.bus.emit('order.updated', order);
    this.kick();
    return order;
  }

  hasActive(sessionId: number): boolean {
    return this.d.repo.listOrders({ sessionId, statuses: ['pending', 'executing'], limit: 1 }).length > 0;
  }

  /** Czy KONKRETNY portfel ma teraz zlecenie w toku — inne portfele tej samej sesji mogą dostać nowe zlecenia równolegle. */
  hasActiveWallet(sessionId: number, walletId: number): boolean {
    if (this.busy.has(this.key(sessionId, walletId))) return true;
    return this.d.repo.listOrders({ sessionId, statuses: ['pending', 'executing'], limit: 1000 }).some((o) => o.walletId === walletId);
  }

  activeOrders(sessionId: number): Order[] {
    return this.d.repo.listOrders({ sessionId, statuses: ['pending', 'executing'] });
  }

  kick(): void {
    this.dispatch();
  }

  /**
   * Odpala wykonanie dla każdego wolnego portfela z gotowym zleceniem — niezależne portfele równolegle
   * (do MAX_CONCURRENT_ORDERS naraz), ten sam portfel zawsze tylko jedno zlecenie na raz. Zastępuje dawną
   * jedną globalną kolejkę sekwencyjną: kilkadziesiąt portfeli może handlować naraz zamiast czekać w rzędzie.
   */
  private dispatch(): void {
    if (this.dispatching) return; // ktoś już odpala nową pracę w tym samym przebiegu — doda ją ten sam przebieg
    this.dispatching = true;
    try {
      if (this.wakeTimer) {
        clearTimeout(this.wakeTimer);
        this.wakeTimer = null;
      }
      if (this.busy.size < MAX_CONCURRENT_ORDERS) {
        const ready = this.d.repo.nextPendingOrdersByWallet(Date.now());
        for (const order of ready) {
          if (this.busy.size >= MAX_CONCURRENT_ORDERS) break;
          const key = this.key(order.sessionId, order.walletId);
          if (this.busy.has(key)) continue;
          this.busy.add(key);
          void this.execute(order).finally(() => {
            this.busy.delete(key);
            this.kick(); // portfel wolny — sprawdź, czy ma kolejne zlecenie (albo inny portfel czeka)
          });
        }
      }
      const at = this.d.repo.nextPendingAttemptAt();
      if (at !== null) this.wakeTimer = setTimeout(() => this.kick(), Math.max(50, at - Date.now()));
    } catch (err) {
      this.d.errors.record('orders.loop', err);
    } finally {
      this.dispatching = false;
    }
  }

  private cancel(order: Order, reason: string): void {
    this.d.bus.emit('order.updated', this.d.repo.updateOrder(order.id, { status: 'cancelled', error: reason }));
  }

  private publish(result: LedgerResult): void {
    const { bus, repo } = this.d;
    bus.emit('order.updated', result.order);
    bus.emit('position.updated', result.position);
    bus.emit('trade.executed', { trade: result.trade, position: result.position, session: result.session });
    bus.emit('session.updated', { session: result.session, token: repo.getSessionToken(result.session.id) });
  }

  private apply(order: Order, fill: Fill): LedgerResult {
    const { repo, ledger, market } = this.d;
    const session = repo.getSession(order.sessionId)!;
    const solUsd = market.solUsdNow();
    if (order.side === 'buy') return ledger.applyBuy(session, order, fill, solUsd);
    return ledger.applySell(session, order, repo.getPosition(order.positionId!)!, fill, solUsd);
  }

  private async execute(pending: Order): Promise<void> {
    const { repo, bus, errors, settings, getExecutor } = this.d;
    const session = repo.getSession(pending.sessionId);
    const token = session ? repo.getSessionToken(session.id) : null;
    if (!session || !token || !EXECUTABLE_SESSION.has(session.status)) {
      this.cancel(pending, 'sesja nieaktywna');
      return;
    }
    const position = pending.positionId ? repo.getPosition(pending.positionId) : null;
    if (pending.side === 'sell' && (!position || position.status !== 'open')) {
      this.cancel(pending, 'pozycja już zamknięta');
      return;
    }
    let order = repo.updateOrder(pending.id, { status: 'executing', attempts: pending.attempts + 1 });
    bus.emit('order.updated', order);
    const executor = getExecutor(session);
    const hooks = {
      onSubmitted: (sig: string) => {
        order = repo.updateOrder(order.id, { txSignature: sig });
        bus.emit('order.updated', order);
      },
    };
    try {
      const ctx = { session, token, walletId: order.walletId, firstBuyOnWallet: !repo.walletHasPosition(session.id, order.walletId) };
      let fill: Fill;
      if (order.side === 'buy') {
        if (!order.valueSol || order.valueSol <= 0) throw new Error('Brak kwoty zlecenia kupna');
        fill = await executor.buy(ctx, order.valueSol, hooks);
      } else {
        // ostatnia pozycja na tym portfelu: sprzedaj całe saldo tokena (bez pyłu)
        const isLast = repo.listOpenPositions(session.id).filter((p) => p.walletId === order.walletId).length === 1;
        fill = await executor.sell(ctx, position!, isLast, hooks);
      }
      this.publish(this.apply(order, fill));
    } catch (err) {
      const retryable = err instanceof RetryableError;
      const max = settings.get().risk.maxOrderRetries;
      const message = errorMessage(err);
      if (retryable && order.attempts < max) {
        order = repo.updateOrder(order.id, {
          status: 'pending',
          error: message,
          nextAttemptAt: Date.now() + 1000 * 2 ** order.attempts,
        });
        errors.record('orders', err, { level: 'warn', context: { orderId: order.id, side: order.side, attempt: order.attempts } });
      } else {
        order = repo.updateOrder(order.id, { status: 'failed', error: message });
        errors.record('orders', err, { context: { orderId: order.id, side: order.side, attempts: order.attempts } });
      }
      bus.emit('order.updated', order);
    }
  }

  /** Anuluje oczekujące zlecenia sesji (np. przy awaryjnym zatrzymaniu). */
  cancelPending(sessionId: number, reason: string, side?: OrderSide): number {
    const pending = this.d.repo
      .listOrders({ sessionId, statuses: ['pending'], limit: 1000 })
      .filter((o) => !side || o.side === side);
    for (const o of pending) this.cancel(o, reason);
    return pending.length;
  }

  /** Czeka aż kolejka sesji się opróżni (lub upłynie limit czasu). */
  async drain(sessionId: number, timeoutMs: number): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (!this.hasActive(sessionId)) return true;
      await sleep(250);
    }
    return !this.hasActive(sessionId);
  }

  /** Po restarcie: zlecenia przerwane w trakcie wykonania — uzgodnienie z siecią lub oznaczenie jako nieudane. */
  async recover(): Promise<void> {
    const { repo, errors, getExecutor, bus } = this.d;
    for (const order of repo.listOrders({ statuses: ['executing'], limit: 1000 })) {
      const session = repo.getSession(order.sessionId);
      const token = session ? repo.getSessionToken(session.id) : null;
      try {
        const ctx = session && token ? { session, token, walletId: order.walletId, firstBuyOnWallet: !repo.walletHasPosition(session.id, order.walletId) } : null;
        const fill = ctx ? await getExecutor(ctx.session).reconcile(ctx, order) : null;
        if (fill) {
          this.publish(this.apply(order, fill));
          errors.record('orders.recovery', `Zlecenie #${order.id} zostało wykonane przed restartem — zaksięgowano`, { level: 'warn' });
        } else {
          bus.emit('order.updated', repo.updateOrder(order.id, { status: 'failed', error: 'przerwane restartem (nie wykonane)' }));
        }
      } catch (err) {
        repo.updateOrder(order.id, { status: 'failed', error: `uzgodnienie nieudane: ${errorMessage(err)}` });
        errors.record('orders.recovery', err, { context: { orderId: order.id, tx: order.txSignature } });
      }
    }
    this.kick();
  }
}
