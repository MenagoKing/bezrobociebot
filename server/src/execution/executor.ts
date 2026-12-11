import type { ExecQuality, ExecutionMode, Order, Position, SessionRecord, TokenInfo, TxMeta } from '../../../shared/types.ts';

/** Wynik wykonania zlecenia (rzeczywisty lub symulowany). */
export interface Fill {
  amount: number; // liczba tokenów (UI)
  decimals: number;
  /** kupno: SOL wydane na swap (z prowizją platformy); sprzedaż: SOL otrzymane (po prowizji platformy) */
  valueSol: number;
  feeSol: number; // prowizja platformy, jeśli znana osobno
  networkFeeSol: number; // opłata sieci + priorytet
  rentSol: number; // rent za utworzenie konta tokena (tylko kupno)
  priceSol: number; // cena efektywna
  marketPriceSol: number; // cena rynkowa w chwili wykonania
  txSignature: string | null;
  /** wycena vs wykonanie (live przez Jupiter) */
  exec?: ExecQuality;
}

export interface ExecContext {
  session: SessionRecord;
  token: TokenInfo;
  /** Portfel, z którego wykonywane jest zlecenie (0 = główny portfel bota). */
  walletId: number;
  /** Pierwszy zakup tokena z tego portfela w sesji (Solana: tworzy konto tokena → rent). */
  firstBuyOnWallet: boolean;
}

export interface ExecHooks {
  /** Wywoływane PRZED wysyłką — podpis/hash i dane do późniejszego rozstrzygnięcia trafiają do bazy. */
  onSubmitted(signature: string, meta?: TxMeta): void;
}

export interface Executor {
  readonly mode: ExecutionMode;
  buy(ctx: ExecContext, valueSol: number, hooks: ExecHooks): Promise<Fill>;
  sell(ctx: ExecContext, position: Position, isLastPosition: boolean, hooks: ExecHooks): Promise<Fill>;
  /** Uzgodnienie zlecenia z siecią: wypełnienie, jeśli transakcja się wykonała; null = nie znaleziono wykonania (jeszcze). */
  reconcile(ctx: ExecContext, order: Order): Promise<Fill | null>;
  /**
   * Gdy `reconcile` nie znalazł wykonania: czy transakcja może się jeszcze wykonać. 'dropped' = na pewno nie
   * (wygasła / jej nonce zajęła inna transakcja), 'pending' = jeszcze nie wiadomo. Wykonawca może przy tym
   * aktywnie zakończyć sprawę (EVM: wysyła transakcję zastępczą, która zajmuje nonce).
   */
  settleUncertain?(ctx: ExecContext, order: Order): Promise<'pending' | 'dropped'>;
}

/** Błąd o niepewnym wyniku (transakcja wysłana, brak potwierdzenia) — nie ponawiamy automatycznie. */
export class UncertainExecutionError extends Error {}

/**
 * Transakcja na pewno się nie wykonała (np. anulowana transakcją zastępczą o tym samym nonce) — ponowienie jest
 * bezpieczne. Kolejka ponawia tak zakończoną sprzedaż; kupna nie (sygnał wejścia sprzed kilku minut jest nieaktualny).
 */
export class NotExecutedError extends Error {}

/**
 * Wycena pokazuje wpływ na cenę ponad limit — zakup pominięty (nic nie poszło do sieci). Limit wpływu przy zakupach
 * pod callout usunięty (11.12); klasa zostaje, bo obsługuje ją services/holders.ts.
 */
export class PriceImpactError extends NotExecutedError {}

/**
 * Sprzedaż pozycji, a w portfelu nie ma już ani jednego tokena (sprzedane poza księgą: ręcznie, callout, „sprzedaj
 * resztki”, wcześniejsza sprzedaż całego salda). Nic nie zostało wysłane do sieci. Kolejka zamyka wtedy pozycję
 * w księdze z zerowym wpływem, zamiast trzymać ją „otwartą” w nieskończoność.
 */
export class NoTokensError extends Error {}
