import { EventEmitter } from 'node:events';
import type {
  AppSettings,
  BotSnapshot,
  Candle,
  ErrorEntry,
  FeedHealth,
  FlowTrade,
  HealthInfo,
  MarketAnalysis,
  MarketSnapshot,
  Order,
  Position,
  SessionRecord,
  SessionStats,
  TokenInfo,
  Trade,
  WalletInfo,
} from '../../../shared/types.ts';

export interface BusEvents {
  'market.tick': { snapshot: MarketSnapshot; candle: Candle | null };
  'market.candles': { candles: Candle[]; replace: boolean };
  'market.analysis': MarketAnalysis;
  'market.feed': FeedHealth;
  'market.trades': { trades: FlowTrade[]; replace: boolean };
  'bot.state': BotSnapshot;
  'session.updated': { session: SessionRecord | null; token: TokenInfo | null };
  'order.updated': Order;
  'trade.executed': { trade: Trade; position: Position; session: SessionRecord };
  'position.updated': Position;
  'stats.updated': SessionStats | null;
  'wallet.updated': WalletInfo;
  'system.health': HealthInfo;
  error: ErrorEntry;
  'settings.updated': AppSettings;
  'risk.breach': { reason: string; action: string };
}

export type BusEventName = keyof BusEvents;
type Handler<K extends BusEventName> = (payload: BusEvents[K]) => void | Promise<void>;

/**
 * Typowana szyna zdarzeń. Błąd w jednym subskrybencie nie przerywa pozostałych
 * ani emitera — trafia do `onHandlerError` (monitor błędów).
 */
export class EventBus {
  private emitter = new EventEmitter();
  onHandlerError: ((event: string, err: unknown) => void) | null = null;

  constructor() {
    this.emitter.setMaxListeners(200);
    // EventEmitter rzuca wyjątek przy emit('error') bez słuchaczy — u nas 'error' to zwykłe zdarzenie domenowe
    this.emitter.on('error', () => undefined);
  }

  on<K extends BusEventName>(event: K, handler: Handler<K>): () => void {
    const wrapped = (payload: BusEvents[K]) => {
      try {
        const result = handler(payload);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch((err) => this.onHandlerError?.(event, err));
        }
      } catch (err) {
        this.onHandlerError?.(event, err);
      }
    };
    this.emitter.on(event, wrapped);
    return () => this.emitter.off(event, wrapped);
  }

  /** Subskrypcja wszystkich zdarzeń (np. dla SSE). */
  onAny(handler: <K extends BusEventName>(event: K, payload: BusEvents[K]) => void): () => void {
    const offs = ALL_EVENTS.map((name) => this.on(name, (p) => handler(name, p)));
    return () => offs.forEach((off) => off());
  }

  emit<K extends BusEventName>(event: K, payload: BusEvents[K]): void {
    this.emitter.emit(event, payload);
  }
}

// Record zmusza kompilator do pilnowania kompletności: nowe zdarzenie w BusEvents bez wpisu tutaj = błąd typów
// (wcześniej zwykła tablica pominęła 'market.trades', przez co panel nie dostawał transakcji na żywo)
const EVENT_NAMES: Record<BusEventName, true> = {
  'market.tick': true,
  'market.candles': true,
  'market.analysis': true,
  'market.feed': true,
  'market.trades': true,
  'bot.state': true,
  'session.updated': true,
  'order.updated': true,
  'trade.executed': true,
  'position.updated': true,
  'stats.updated': true,
  'wallet.updated': true,
  'system.health': true,
  error: true,
  'settings.updated': true,
  'risk.breach': true,
};
const ALL_EVENTS = Object.keys(EVENT_NAMES) as BusEventName[];
