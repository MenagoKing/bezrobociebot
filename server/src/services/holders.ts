import type { Position, SessionRecord, TokenInfo, TradingWallet, WalletKind } from '../../../shared/types.ts';
import { RetryableError, UserError, sleep } from '../core/util.ts';
import { NoTokensError, PriceImpactError, UncertainExecutionError, type Executor } from '../execution/executor.ts';
import { logger } from '../core/logger.ts';

// Holders: wygenerowane hurtowo konta pump.fun (grupa 'generated') kupują token sesji — każde za tę samą kwotę
// (suma / liczba holderów). Zakupy idą prosto przez wykonawcę (Jupiter / PancakeSwap / paper), poza kolejką sesji:
// to nie są pozycje handlowe bota, więc silnik ich nie sprzedaje (TP/SL) i nie liczą się do limitów sesji.
// Po HOLD_MS od startu przebieg sam zamyka pozycje: wstrzymuje dalsze zakupy i sprzedaje token ze wszystkich portfeli,
// które go kupiły (także po restarcie serwera — termin jest zapisany w stanie).

export const MAX_HOLDERS = 200;
/** pozycje holderów zamykane automatycznie po tylu ms od startu */
export const HOLD_MS = 5 * 60_000;
/**
 * Otwarcie i zamknięcie mają trwać krótko: starty zakupów (i sprzedaży) rozłożone w OPEN_SPREAD_MS / CLOSE_SPREAD_MS
 * — 200 portfeli → start co ~50 ms. Nie szybciej niż co MIN_STEP_MS: jedna wymiana to 2 zapytania do Jupitera
 * (wycena + transakcja), więc 20 wymian/s ≈ 40 zapytań/s z limitu 50/s planu — reszta zostaje dla handlu sesji.
 * Przy kilku portfelach odstęp najwyżej MAX_STEP_MS. Każdy start z losowym przesunięciem ±40% odstępu.
 */
const OPEN_SPREAD_MS = 10_000;
const CLOSE_SPREAD_MS = 10_000;
const MIN_STEP_MS = 50;
const MAX_STEP_MS = 500;
/** transakcji w locie naraz (różne portfele — bez kolizji nonce / blockhash): potwierdzenie trwa kilka s, więc przy
 * 20 startach/s w locie bywa ~100 */
const MAX_IN_FLIGHT = 120;
const stepFor = (spreadMs: number, n: number) => Math.min(Math.max(spreadMs / Math.max(1, n), MIN_STEP_MS), MAX_STEP_MS);
/**
 * Limit zapytań (HTTP 429 z Jupitera / RPC) albo błąd sieci PRZED wysłaniem transakcji — nic nie poszło do sieci,
 * więc ponawiamy z rosnącą przerwą zamiast oznaczać portfel jako nieudany.
 */
const RETRY_ATTEMPTS = 6;
const RETRY_BASE_MS = 1500;
/** nieudana sprzedaż (inny błąd niż limit): tyle prób */
const SELL_ATTEMPTS = 6;
/** zapis stanu do bazy najwyżej co tyle ms (setki aktualizacji przy 200 portfelach) */
const SAVE_EVERY_MS = 500;

/** prosty semafor: najwyżej `n` zadań naraz */
class Gate {
  private active = 0;
  private waiting: (() => void)[] = [];
  private n: number;
  constructor(n: number) {
    this.n = n;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.n) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}
/** po restarcie serwera zamykanie rusza najwcześniej po tym czasie (monitor sald, RPC, rynek muszą wstać) */
const RESUME_DELAY_MS = 20_000;

export type HolderItemStatus = 'pending' | 'buying' | 'opened' | 'skipped' | 'failed' | 'uncertain' | 'stopped';
/** zamknięcie pozycji: open → selling → closed (sprzedane) / empty (nie było tokenów) / sell_failed */
export type HolderCloseStatus = 'open' | 'selling' | 'closed' | 'empty' | 'sell_failed';
export type HoldersPhase = 'buying' | 'holding' | 'closing' | 'done';

export interface HolderItem {
  walletId: number;
  label: string;
  address: string;
  status: HolderItemStatus;
  valueNative: number;
  amount: number | null;
  decimals: number | null;
  txSignature: string | null;
  error: string | null;
  at: number | null;
  close: HolderCloseStatus | null;
  sellTx: string | null;
  /** waluta natywna otrzymana ze sprzedaży */
  proceedsNative: number | null;
  closedAt: number | null;
}

export interface HoldersRun {
  id: number;
  /** przebieg trwa (zakupy, trzymanie albo zamykanie) */
  running: boolean;
  phase: HoldersPhase;
  /** Stop: bez kolejnych zakupów (zamknięcie pozycji i tak nastąpi) */
  stopRequested: boolean;
  startedAt: number;
  /** termin automatycznego zamknięcia pozycji */
  closeAt: number;
  finishedAt: number | null;
  sessionId: number;
  mode: 'paper' | 'live';
  token: TokenInfo;
  count: number;
  sumUsd: number;
  perWalletUsd: number;
  perWalletNative: number;
  nativeUsd: number;
  opened: number;
  failed: number;
  skipped: number;
  closed: number;
  closeFailed: number;
  proceedsNative: number;
  items: HolderItem[];
}

export interface HoldersDeps {
  activeSession(): SessionRecord | null;
  getSession(id: number): SessionRecord | null;
  sessionToken(sessionId: number): TokenInfo | null;
  getExecutor(session: { mode: string; chain: string }): Executor;
  isSolana(chain: string): boolean;
  /** wygenerowane konta danej sieci, posortowane po nazwie */
  holderWallets(kind: WalletKind): TradingWallet[];
  /** saldo natywne portfela z monitora (null = nieznane) */
  nativeBalance(chain: string, walletId: number): number | null;
  gasReserve(chain: string): number;
  nativeUsd(chain: string): Promise<number>;
  /** portfel ma zlecenie w kolejce sesji — nie kupujemy z niego równolegle */
  walletBusy(sessionId: number, walletId: number): boolean;
  refreshBalances(): Promise<void>;
  recordError(where: string, err: unknown): void;
  loadState(): string | null;
  saveState(json: string): void;
  /** do testów */
  now?(): number;
  holdMs?: number;
  /** podstawa przerwy między ponowieniami (ms) */
  retryMs?: number;
  resumeDelayMs?: number;
  maxInFlight?: number;
  openSpreadMs?: number;
  closeSpreadMs?: number;
}

/** limit zapytań (429) albo błąd sieci przy zapytaniu — RetryableError z fetchJson / RPC */
const isRateLimited = (err: unknown) => err instanceof RetryableError || (err instanceof Error && /HTTP 429|rate limit|Too Many Requests/i.test(err.message));

/** pozycja trzyma tokeny (albo mogła je kupić — zakup niepewny) i nie jest jeszcze zamknięta */
const holdsTokens = (it: HolderItem) => (it.status === 'opened' || it.status === 'uncertain') && (it.close === null || it.close === 'open' || it.close === 'selling');

export class HoldersService {
  private run: HoldersRun | null = null;
  private seq = 0;
  private d: HoldersDeps;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private closing: Promise<void> | null = null;
  private buying: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(d: HoldersDeps) {
    this.d = d;
    try {
      const saved = d.loadState();
      if (saved) {
        const r = JSON.parse(saved) as HoldersRun;
        this.run = r;
        this.seq = r.id;
        if (r.running) this.resumeAfterRestart(r);
      }
    } catch {
      this.run = null;
    }
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** restart serwera w trakcie: zakupy nie wznawiają się, ale otwarte pozycje zostaną zamknięte w terminie */
  private resumeAfterRestart(r: HoldersRun): void {
    for (const it of r.items) {
      if (it.status === 'pending') it.status = 'stopped';
      if (it.status === 'buying') it.status = 'uncertain';
      if (it.close === 'selling') it.close = 'open';
      if (it.status === 'uncertain' && it.close === null) it.close = 'open';
    }
    r.stopRequested = true;
    if (!r.items.some(holdsTokens)) {
      r.running = false;
      r.phase = 'done';
      r.finishedAt ??= this.now();
      this.save();
      return;
    }
    r.phase = 'holding';
    this.save();
    const delay = Math.max(r.closeAt - this.now(), this.d.resumeDelayMs ?? RESUME_DELAY_MS);
    logger.info({ id: r.id, inSec: Math.round(delay / 1000) }, 'holders: po restarcie — zamknięcie pozycji zaplanowane');
    this.closeTimer = setTimeout(() => void this.closeAll('termin po restarcie'), delay);
  }

  status(): HoldersRun | null {
    return this.run;
  }

  async start(input: { count: number; sumUsd: number }): Promise<HoldersRun> {
    if (this.run?.running) throw new UserError('Przebieg holderów trwa — poczekaj na zamknięcie pozycji albo zamknij je teraz', 409);
    const count = Math.floor(input.count);
    if (!(count >= 1 && count <= MAX_HOLDERS)) throw new UserError(`Liczba holderów: 1–${MAX_HOLDERS}`);
    if (!(input.sumUsd > 0)) throw new UserError('Suma musi być dodatnia');
    const session = this.d.activeSession();
    if (!session) throw new UserError('Brak aktywnej sesji — holderzy kupują token sesji (zakładka Start)');
    const token = this.d.sessionToken(session.id);
    if (!token) throw new UserError('Sesja nie ma tokena');
    const kind: WalletKind = this.d.isSolana(token.chain) ? 'solana' : 'evm';
    const wallets = this.d.holderWallets(kind);
    if (wallets.length < count) {
      throw new UserError(`Za mało portfeli: wybrano ${count}, wygenerowanych kont ${kind === 'solana' ? 'Solana' : 'BNB'} jest ${wallets.length}`);
    }
    // aktualny kurs waluty sieci (cena tokena i trasa — z wyceny wykonawcy przy zakupie)
    const nativeUsd = token.priceSol > 0 && token.priceUsd > 0 ? token.priceUsd / token.priceSol : await this.d.nativeUsd(token.chain);
    if (!(nativeUsd > 0)) throw new UserError(`Brak kursu ${token.nativeSymbol} — spróbuj za chwilę`);
    // wykonawca rzuci, gdy live jest wyłączony na serwerze — sprawdzamy przed startem, nie przy każdym portfelu
    this.d.getExecutor(session);

    const perWalletUsd = input.sumUsd / count;
    const perWalletNative = perWalletUsd / nativeUsd;
    const startedAt = this.now();
    const holdMs = this.d.holdMs ?? HOLD_MS;
    const run: HoldersRun = {
      id: ++this.seq,
      running: true,
      phase: 'buying',
      stopRequested: false,
      startedAt,
      closeAt: startedAt + holdMs,
      finishedAt: null,
      sessionId: session.id,
      mode: session.mode,
      token,
      count,
      sumUsd: input.sumUsd,
      perWalletUsd,
      perWalletNative,
      nativeUsd,
      opened: 0,
      failed: 0,
      skipped: 0,
      closed: 0,
      closeFailed: 0,
      proceedsNative: 0,
      items: wallets.slice(0, count).map((w) => ({
        walletId: w.id,
        label: w.label || `Portfel #${w.id}`,
        address: w.address,
        status: 'pending',
        valueNative: perWalletNative,
        amount: null,
        decimals: null,
        txSignature: null,
        error: null,
        at: null,
        close: null,
        sellTx: null,
        proceedsNative: null,
        closedAt: null,
      })),
    };
    this.run = run;
    this.saveNow();
    logger.info({ count, sumUsd: input.sumUsd, token: token.symbol, mode: session.mode, closeInSec: holdMs / 1000 }, 'holders: start');
    this.buying = this.buyAll(run, session).catch((err) => this.d.recordError('holders', err));
    this.closeTimer = setTimeout(() => void this.closeAll(`${Math.round(holdMs / 60_000)} min od startu`), holdMs);
    return run;
  }

  /** Stop: bez kolejnych zakupów; otwarte pozycje zamkną się w terminie (albo przyciskiem „Zamknij teraz”). */
  stop(): HoldersRun | null {
    const run = this.run;
    if (!run?.running) return run;
    run.stopRequested = true;
    this.save();
    logger.info({ id: run.id }, 'holders: stop zakupów (trwające transakcje dokończą się)');
    return run;
  }

  /** Zamknięcie pozycji od razu, bez czekania na termin. */
  closeNow(): HoldersRun | null {
    const run = this.run;
    if (!run?.running) return run;
    void this.closeAll('ręcznie');
    return run;
  }

  shutdown(): void {
    if (this.run?.running) this.run.stopRequested = true;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    this.saveNow();
  }

  /** do testów: czeka na koniec zakupów i zamykania */
  async idle(): Promise<void> {
    await this.buying;
    await this.closing;
  }

  /** przerwa przed kolejną próbą po limicie zapytań: rosnąca, z losowym składnikiem */
  private retryDelay(attempt: number): number {
    const base = this.d.retryMs ?? RETRY_BASE_MS;
    return base * attempt + Math.random() * base;
  }

  private async buyAll(run: HoldersRun, session: SessionRecord): Promise<void> {
    const executor = this.d.getExecutor(session);
    const reserve = this.d.gasReserve(run.token.chain);
    const gate = new Gate(this.d.maxInFlight ?? MAX_IN_FLIGHT);
    const step = stepFor(this.d.openSpreadMs ?? OPEN_SPREAD_MS, run.items.length);
    try {
      const tasks: Promise<void>[] = [];
      for (let i = 0; i < run.items.length; i++) {
        const it = run.items[i]!;
        // planowy start i-tego zakupu (od startu przebiegu), z przesunięciem ±40% odstępu
        const at = run.startedAt + i * step + (i > 0 ? (Math.random() - 0.5) * 0.8 * step : 0);
        const wait = at - this.now();
        if (wait > 0) await sleep(wait);
        if (run.stopRequested) break;
        tasks.push(gate.run(async () => {
          if (run.stopRequested) return; // czekał na wolne miejsce, a w tym czasie przyszło zamknięcie
          await this.buyOne(run, it, session, executor, reserve);
          this.save();
        }));
      }
      await Promise.all(tasks);
    } finally {
      for (const it of run.items) if (it.status === 'pending') it.status = 'stopped';
      if (run.phase === 'buying') run.phase = 'holding';
      this.saveNow();
      logger.info({ id: run.id, opened: run.opened, failed: run.failed, skipped: run.skipped, sec: Math.round((this.now() - run.startedAt) / 1000) }, 'holders: zakupy zakończone');
      void this.d.refreshBalances().catch(() => undefined);
    }
  }

  private async buyOne(run: HoldersRun, it: HolderItem, session: SessionRecord, executor: Executor, reserve: number): Promise<void> {
    const token = run.token;
    it.at = this.now();
    if (this.d.walletBusy(session.id, it.walletId)) {
      it.status = 'skipped';
      it.error = 'portfel ma zlecenie w sesji bota';
      run.skipped++;
      return;
    }
    if (session.mode === 'live') {
      const bal = this.d.nativeBalance(token.chain, it.walletId);
      if (bal !== null && bal < it.valueNative + reserve) {
        it.status = 'skipped';
        it.error = `brak środków: ${bal.toFixed(6)} ${token.nativeSymbol}, potrzeba ${(it.valueNative + reserve).toFixed(6)} (z rezerwą na opłaty)`;
        run.skipped++;
        return;
      }
    }
    it.status = 'buying';
    this.save();
    try {
      const fill = await this.withRetry(run, it, 'kupno', () =>
        executor.buy({ session, token, walletId: it.walletId, firstBuyOnWallet: true }, it.valueNative, {
          onSubmitted: (sig) => {
            it.txSignature = sig;
            this.save();
          },
        }),
        () => !!it.txSignature,
      );
      it.status = 'opened';
      it.close = 'open';
      it.amount = fill.amount;
      it.decimals = fill.decimals;
      it.txSignature = fill.txSignature ?? it.txSignature;
      it.error = null;
      run.opened++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      it.error = msg;
      if (err instanceof UncertainExecutionError && it.txSignature) {
        // transakcja mogła przejść — przy zamykaniu sprzedamy, co jest w portfelu
        it.status = 'uncertain';
        it.close = 'open';
      } else {
        it.status = err instanceof PriceImpactError ? 'skipped' : 'failed';
        if (it.status === 'skipped') run.skipped++;
        else run.failed++;
      }
      if (!(err instanceof PriceImpactError)) this.d.recordError('holders', err);
    } finally {
      it.at = this.now();
    }
  }

  /** Zamknięcie: koniec zakupów, czekamy na trwające, potem sprzedaż tokena ze wszystkich portfeli z pozycją. */
  private closeAll(reason: string): Promise<void> {
    if (this.closing) return this.closing;
    const run = this.run;
    if (!run?.running) return Promise.resolve();
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    run.stopRequested = true;
    run.phase = 'closing';
    this.save();
    logger.info({ id: run.id, reason }, 'holders: zamykanie pozycji');
    this.closing = (async () => {
      try {
        await this.buying; // zakup w locie kończy się, zanim sprzedamy
        const session = this.d.getSession(run.sessionId) ?? ({ id: run.sessionId, mode: run.mode, chain: run.token.chain } as SessionRecord);
        const executor = this.d.getExecutor({ mode: run.mode, chain: run.token.chain });
        const toClose = run.items.filter(holdsTokens);
        const gate = new Gate(this.d.maxInFlight ?? MAX_IN_FLIGHT);
        const tasks: Promise<void>[] = [];
        const step = stepFor(this.d.closeSpreadMs ?? CLOSE_SPREAD_MS, toClose.length);
        for (const it of toClose) {
          tasks.push(gate.run(async () => {
            await this.sellOne(run, it, session, executor);
            this.save();
          }));
          await sleep(step * (0.6 + Math.random() * 0.8));
        }
        await Promise.all(tasks);
      } catch (err) {
        this.d.recordError('holders', err);
      } finally {
        run.running = false;
        run.phase = 'done';
        run.finishedAt = this.now();
        this.saveNow();
        logger.info({ id: run.id, closed: run.closed, closeFailed: run.closeFailed, proceeds: run.proceedsNative }, 'holders: pozycje zamknięte');
        void this.d.refreshBalances().catch(() => undefined);
        this.closing = null;
      }
    })();
    return this.closing;
  }

  private async sellOne(run: HoldersRun, it: HolderItem, session: SessionRecord, executor: Executor): Promise<void> {
    it.close = 'selling';
    this.save();
    // zakup niepewny: ilość nieznana — „pozycja” większa niż saldo, więc wykonawca sprzeda całe saldo tokena
    const position = {
      id: 0,
      sessionId: run.sessionId,
      walletId: it.walletId,
      status: 'open',
      openedAt: it.at ?? run.startedAt,
      amount: it.amount ?? 1e30,
      decimals: it.decimals ?? 0,
    } as Position;
    for (let attempt = 1; attempt <= SELL_ATTEMPTS; attempt++) {
      try {
        const fill = await executor.sell({ session, token: run.token, walletId: it.walletId, firstBuyOnWallet: false }, position, true, {
          onSubmitted: (sig) => {
            it.sellTx = sig;
            this.save();
          },
        });
        it.close = 'closed';
        it.sellTx = fill.txSignature ?? it.sellTx;
        it.proceedsNative = fill.valueSol;
        it.closedAt = this.now();
        it.error = null;
        run.closed++;
        run.proceedsNative += fill.valueSol;
        return;
      } catch (err) {
        if (err instanceof NoTokensError) {
          // nic do sprzedania (zakup niepewny się nie wykonał albo token sprzedany wcześniej, np. sprzątanie po sesji)
          it.close = 'empty';
          it.closedAt = this.now();
          it.error = null;
          run.closed++;
          return;
        }
        it.error = `sprzedaż (próba ${attempt}/${SELL_ATTEMPTS}): ${err instanceof Error ? err.message : String(err)}`;
        this.save();
        // wysłana, ale niepotwierdzona — ponowienie groziłoby podwójną sprzedażą
        if (err instanceof UncertainExecutionError && it.sellTx) break;
        if (attempt < SELL_ATTEMPTS) await sleep(this.retryDelay(attempt));
        else this.d.recordError('holders', err);
      }
    }
    it.close = 'sell_failed';
    it.closedAt = this.now();
    run.closeFailed++;
  }

  /**
   * Ponawia operację po limicie zapytań / błędzie sieci, ale tylko gdy nic jeszcze nie poszło do sieci
   * (`submitted` = false) i przed terminem zamknięcia — inaczej błąd idzie dalej.
   */
  private async withRetry<T>(run: HoldersRun, it: HolderItem, what: string, fn: () => Promise<T>, submitted: () => boolean): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (!isRateLimited(err) || submitted() || attempt >= RETRY_ATTEMPTS || run.stopRequested) throw err;
        it.error = `${what}: limit zapytań, ponawiam (${attempt}/${RETRY_ATTEMPTS - 1})`;
        this.save();
        await sleep(this.retryDelay(attempt));
      }
    }
  }

  /** zapis z dławieniem — przy setkach aktualizacji baza dostaje najwyżej jeden zapis na SAVE_EVERY_MS */
  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, SAVE_EVERY_MS);
  }

  private saveNow(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.run) return;
    try {
      this.d.saveState(JSON.stringify(this.run));
    } catch {
      // zapis stanu nie może zatrzymać transakcji
    }
  }
}
