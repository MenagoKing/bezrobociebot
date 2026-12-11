import { logger } from '../core/logger.ts';
import type { PlatformSeller } from './calloutPositionGuard.ts';

// Pozycje FOMO trzymane dłużej (tryb „managed”, 11.12). Zamiast kupować i sprzedawać pod każdy Thesis (≈7% straty na
// cykl, 249 cykli w 30 h), konto trzyma pozycję losowo 20–40 min i dopisuje do niej kolejne Thesis, gdy przyjdzie jego
// kolej. Księga pilnuje wyjścia: stop-loss od ceny wejścia, trailing stop od szczytu, koniec czasu trzymania i zmiana
// tokena calloutów. Sprzedaż zawsze na łańcuchu — sprzedaż na stronie fomo oznacza Thesis jako „Closed” i znika z GMGN.

export const FOMO_POSITIONS_KEY = 'fomo.positions';
/** co ile sprawdzamy pozycje (cena z feedu sesji albo DexScreener) */
export const FOMO_TICK_MS = 5_000;
/** odstęp między sprzedażami przy likwidacji na koniec sesji */
export const FAST_EXIT_GAP_MS = 3_000;
/** po nieudanej sprzedaży kolejna próba najwcześniej po tylu ms */
const SELL_RETRY_MS = 60_000;
const SELL_ATTEMPTS = 3;
const SELL_ATTEMPT_GAP_MS = 5_000;

export interface FomoManagedCfg {
  holdMinMinutes: number;
  holdMaxMinutes: number;
  /** % spadku od ceny wejścia (0 = wyłączony) */
  stopLossPct: number;
  /** % spadku od szczytu po wzroście ponad cenę wejścia (0 = wyłączony) */
  trailingPct: number;
  /** odstęp między planowymi wyjściami kont (koniec czasu, zmiana tokena) — sekundy, losowo z zakresu */
  exitGapMinSec: number;
  exitGapMaxSec: number;
}

export interface FomoPosition {
  walletId: number;
  label: string;
  chain: string;
  token: string;
  openedAt: number;
  /** planowe wyjście (koniec czasu trzymania) */
  sellAt: number;
  /** średnia cena wejścia (USD), ważona dokupieniami; null = nieznana (brak ceny przy otwarciu) */
  entryPrice: number | null;
  peakPrice: number | null;
  lastPrice: number | null;
  /** zainwestowane USD (zakupy strony fomo) — do wyceny pozycji: invested × cena / cena wejścia */
  investedUsd: number;
  theses: number;
  lastThesisAt: number;
  topUps: number;
  /** trwa sprzedaż / ostatnia nieudana próba */
  selling: boolean;
  exitReason: string | null;
  nextSellTryAt: number;
}

export interface FomoClosed {
  walletId: number;
  label: string;
  token: string;
  openedAt: number;
  closedAt: number;
  reason: string;
  investedUsd: number;
  proceedsUsd: number | null;
  resultUsd: number | null;
  theses: number;
}

interface Stored {
  open: Record<string, FomoPosition>;
  closed: FomoClosed[];
  /** token (małe litery) → konto → ile Thesis opublikowało na tym tokenie (kolejka „po kolei przez wszystkie konta”) */
  rounds: Record<string, Record<string, number>>;
  /** wyprzedaż po końcu sesji czekająca na karencję (restart sesji na tym samym tokenie ją odwołuje) */
  pendingLiquidation?: { chain: string; token: string; reason: string; at: number } | null;
}

export interface FomoPositionsDeps {
  getMeta: (k: string) => string | null;
  setMeta: (k: string, v: string) => void;
  cfg: () => FomoManagedCfg;
  enabled: () => boolean;
  /** bieżący token calloutów (sesja albo CA); null = brak */
  currentToken: () => { chain: string; tokenAddress: string } | null;
  /** token działającej sesji (null = brak sesji) — restart sesji na tym samym tokenie odwołuje wyprzedaż */
  runningSessionToken?: () => { chain: string; tokenAddress: string } | null;
  priceUsd: (t: { chain: string; tokenAddress: string }) => Promise<number | null>;
  seller: PlatformSeller | undefined;
  now?: () => number;
  random?: () => number;
}

const CLOSED_MAX = 300;

export class FomoPositionBook {
  private s: Stored = { open: {}, closed: [], rounds: {} };
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /** najwcześniejszy termin kolejnego planowego wyjścia (rozłożenie wyjść w czasie) */
  private nextPlannedExitAt = 0;
  private prices = new Map<string, { at: number; price: number | null }>();

  private readonly d: FomoPositionsDeps;

  constructor(d: FomoPositionsDeps) {
    this.d = d;
    try {
      const raw = JSON.parse(d.getMeta(FOMO_POSITIONS_KEY) ?? '{}');
      this.s = { open: raw.open ?? {}, closed: Array.isArray(raw.closed) ? raw.closed : [], rounds: raw.rounds ?? {}, pendingLiquidation: raw.pendingLiquidation ?? null };
      // po restarcie nic nie jest „w trakcie” — nieudokończona sprzedaż ruszy od nowa
      for (const p of Object.values(this.s.open)) p.selling = false;
    } catch {
      // uszkodzony zapis — pusta księga
    }
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }
  private rand(): number {
    return (this.d.random ?? Math.random)();
  }
  private save(): void {
    try {
      this.d.setMeta(FOMO_POSITIONS_KEY, JSON.stringify(this.s));
    } catch (err) {
      logger.warn({ err }, 'FOMO pozycje: nie zapisałem księgi');
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), FOMO_TICK_MS);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get(walletId: number): FomoPosition | null {
    return this.s.open[walletId] ?? null;
  }
  /** konto jest w trakcie wyjścia — nie publikujemy z niego */
  busy(walletId: number): boolean {
    const p = this.s.open[walletId];
    return !!p && (p.selling || p.exitReason !== null);
  }

  /** ile Thesis konto opublikowało na tokenie */
  roundOf(token: string, walletId: number): number {
    return this.s.rounds[token.toLowerCase()]?.[walletId] ?? 0;
  }

  /** Bieżąca wycena pozycji w USD (z ceny wejścia i zainwestowanej kwoty); null = nie da się policzyć. */
  valueUsd(p: FomoPosition, price: number | null = p.lastPrice): number | null {
    if (!p.entryPrice || !price) return null;
    return (p.investedUsd * price) / p.entryPrice;
  }

  private async price(chain: string, token: string): Promise<number | null> {
    const k = `${chain}:${token.toLowerCase()}`;
    const c = this.prices.get(k);
    if (c && this.now() - c.at < FOMO_TICK_MS) return c.price;
    const price = await this.d.priceUsd({ chain, tokenAddress: token }).catch(() => null);
    this.prices.set(k, { at: this.now(), price });
    return price;
  }

  /** Po opublikowanym Thesis: nowa pozycja albo dopisanie Thesis (i ewentualnego dokupienia) do istniejącej. */
  async onPublished(w: { id: number; label: string }, chain: string, token: string, boughtUsd: number): Promise<FomoPosition> {
    const tok = token.toLowerCase();
    const price = await this.price(chain, token);
    const now = this.now();
    const rounds = (this.s.rounds[tok] ??= {});
    rounds[w.id] = (rounds[w.id] ?? 0) + 1;
    // tylko bieżący token zostaje w kolejce
    for (const k of Object.keys(this.s.rounds)) if (k !== tok) delete this.s.rounds[k];
    let p: FomoPosition | undefined = this.s.open[w.id];
    if (p && p.token.toLowerCase() !== tok) p = undefined;
    if (!p) {
      const c = this.d.cfg();
      const lo = Math.min(c.holdMinMinutes, c.holdMaxMinutes);
      const hi = Math.max(c.holdMinMinutes, c.holdMaxMinutes);
      p = {
        walletId: w.id,
        label: w.label,
        chain,
        token,
        openedAt: now,
        sellAt: now + (lo + this.rand() * (hi - lo)) * 60_000,
        entryPrice: price,
        peakPrice: price,
        lastPrice: price,
        investedUsd: boughtUsd,
        theses: 0,
        lastThesisAt: now,
        topUps: 0,
        selling: false,
        exitReason: null,
        nextSellTryAt: 0,
      };
      this.s.open[w.id] = p;
    } else if (boughtUsd > 0) {
      // dokupienie przez stronę (pozycja spadła poniżej progu widoczności): średnia cena wejścia ważona kwotą
      if (p.entryPrice && price) {
        const units = p.investedUsd / p.entryPrice + boughtUsd / price;
        p.investedUsd += boughtUsd;
        p.entryPrice = p.investedUsd / units;
      } else p.investedUsd += boughtUsd;
      p.topUps++;
    }
    p.theses++;
    p.lastThesisAt = now;
    if (price) {
      p.lastPrice = price;
      p.peakPrice = Math.max(p.peakPrice ?? price, price);
      if (!p.entryPrice) p.entryPrice = price;
    }
    this.save();
    return p;
  }

  /** Ręczne zamknięcie (panel) albo przed ponownym otwarciem — sprzedaż od razu. */
  async closeNow(walletId: number, reason: string): Promise<FomoClosed | null> {
    const p = this.s.open[walletId];
    if (!p || p.selling) return null;
    p.exitReason = reason;
    return this.sell(p);
  }

  /** Szybka likwidacja (koniec sesji): wyjścia co `FAST_EXIT_GAP_MS` zamiast losowego odstępu, aż księga będzie pusta. */
  private fastExit = false;

  /**
   * Koniec sesji (11.12): WSZYSTKIE pozycje FOMO idą do sprzedaży — po kolei co kilka sekund, nieudane ponawiane
   * (SELL_RETRY_MS), dopóki tokenów nie ma na portfelu. Pozycja w trakcie sprzedaży dostaje tylko nowy powód.
   */
  liquidateAll(reason: string): number {
    this.s.pendingLiquidation = null;
    const list = Object.values(this.s.open);
    for (const p of list) {
      p.exitReason = reason;
      p.nextSellTryAt = 0;
    }
    if (list.length) {
      this.fastExit = true;
      this.nextPlannedExitAt = 0;
    }
    this.save();
    return list.length;
  }

  /**
   * Koniec sesji z karencją (11.12): sesje na tym samym tokenie są często zatrzymywane i od razu uruchamiane ponownie
   * (26 razy w 30 h na Xanai) — wyprzedaż przy każdym zatrzymaniu to pełny cykl ~7% na każdej pozycji. Wyprzedaż
   * czeka `graceMs`; gdy w tym czasie ruszy sesja na tym samym tokenie, pozycje zostają. Inaczej `liquidateAll`.
   */
  scheduleLiquidation(token: { chain: string; tokenAddress: string }, reason: string, graceMs: number): number {
    const n = Object.keys(this.s.open).length;
    if (!n) return 0;
    this.s.pendingLiquidation = { chain: token.chain, token: token.tokenAddress, reason, at: this.now() + graceMs };
    this.save();
    return n;
  }

  /** Oczekująca wyprzedaż po końcu sesji (null = brak). */
  pendingLiquidation(): Stored['pendingLiquidation'] {
    return this.s.pendingLiquidation ?? null;
  }

  private checkPendingLiquidation(): void {
    const p = this.s.pendingLiquidation;
    if (!p) return;
    const run = this.d.runningSessionToken?.() ?? null;
    if (run && run.chain === p.chain && run.tokenAddress.toLowerCase() === p.token.toLowerCase()) {
      this.s.pendingLiquidation = null;
      this.save();
      logger.info({ token: p.token }, 'FOMO pozycje: sesja na tym samym tokenie wznowiona — pozycje zostają');
      return;
    }
    if (this.now() < p.at) return;
    this.s.pendingLiquidation = null;
    const n = this.liquidateAll(p.reason);
    if (n) logger.info({ positions: n, reason: p.reason }, 'FOMO pozycje: karencja minęła bez nowej sesji — sprzedaję wszystkie');
  }

  /** Wszystkie otwarte pozycje do sprzedaży (zmiana tokena, wyłączenie trybu) — wyjścia rozłożone w czasie. */
  closeAll(reason: string): void {
    for (const p of Object.values(this.s.open)) if (!p.exitReason) p.exitReason = reason;
    this.save();
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.checkPendingLiquidation();
      const c = this.d.cfg();
      const cur = this.d.currentToken();
      const now = this.now();
      const urgent: FomoPosition[] = [];
      for (const p of Object.values(this.s.open)) {
        if (p.selling) continue;
        const onCurrent = !!cur && cur.chain === p.chain && cur.tokenAddress.toLowerCase() === p.token.toLowerCase();
        // w karencji po końcu sesji cel calloutów chwilowo znika — to nie zmiana tokena
        const waiting = this.s.pendingLiquidation?.token.toLowerCase() === p.token.toLowerCase();
        if (!p.exitReason && !onCurrent && !waiting) p.exitReason = 'zmiana tokena calloutów';
        if (!p.exitReason && !this.d.enabled()) p.exitReason = 'tryb trzymania wyłączony';
        const price = await this.price(p.chain, p.token);
        if (price) {
          p.lastPrice = price;
          p.peakPrice = Math.max(p.peakPrice ?? price, price);
          if (!p.entryPrice) p.entryPrice = price;
        }
        if (!p.exitReason && price && p.entryPrice) {
          if (c.stopLossPct > 0 && price <= p.entryPrice * (1 - c.stopLossPct / 100)) {
            p.exitReason = `stop-loss −${c.stopLossPct}% (cena ${fmtPct(price / p.entryPrice - 1)} od wejścia)`;
            urgent.push(p);
          } else if (c.trailingPct > 0 && p.peakPrice && p.peakPrice > p.entryPrice && price <= p.peakPrice * (1 - c.trailingPct / 100)) {
            p.exitReason = `trailing stop −${c.trailingPct}% od szczytu (${fmtPct(p.peakPrice / p.entryPrice - 1)} → ${fmtPct(price / p.entryPrice - 1)})`;
            urgent.push(p);
          }
        }
        if (!p.exitReason && now >= p.sellAt) p.exitReason = `koniec czasu trzymania (${Math.round((p.sellAt - p.openedAt) / 60_000)} min)`;
      }
      this.save();
      // stop-loss / trailing: wszystkie od razu, równolegle (to awaria — czekanie tylko pogłębia stratę)
      await Promise.all(urgent.filter((p) => now >= p.nextSellTryAt).map((p) => this.sell(p)));
      // planowe wyjścia: po jednym, z losowym odstępem — 23 konta naraz same zrobiłyby dump na cienkiej puli
      if (now >= this.nextPlannedExitAt) {
        const next = Object.values(this.s.open)
          .filter((p) => p.exitReason && !p.selling && now >= p.nextSellTryAt)
          .sort((a, b) => a.sellAt - b.sellAt)[0];
        if (next) {
          const lo = Math.min(c.exitGapMinSec, c.exitGapMaxSec);
          const hi = Math.max(c.exitGapMinSec, c.exitGapMaxSec);
          this.nextPlannedExitAt = this.fastExit ? now + FAST_EXIT_GAP_MS : now + (lo + this.rand() * (hi - lo)) * 1000;
          void this.sell(next);
        }
        if (!Object.keys(this.s.open).length) this.fastExit = false;
      }
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'FOMO pozycje: błąd sprawdzania');
    } finally {
      this.ticking = false;
    }
  }

  /** Sprzedaż całego salda tokena z portfela na łańcuchu; pozycja znika z księgi po sukcesie albo gdy tokenów już nie ma. */
  private async sell(p: FomoPosition): Promise<FomoClosed | null> {
    const seller = this.d.seller;
    if (!seller || p.selling) return null;
    p.selling = true;
    this.save();
    const reason = p.exitReason ?? 'zamknięcie';
    try {
      let lastErr = '';
      for (let i = 0; i < SELL_ATTEMPTS; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, SELL_ATTEMPT_GAP_MS * i));
        const bal = await seller.balanceRaw(p.walletId, p.token, p.chain).catch(() => null);
        if (bal === null) {
          lastErr = 'nie odczytałem salda tokena';
          continue;
        }
        if (bal <= 0n) return this.closed(p, reason, null, 'tokenów już nie ma na portfelu');
        const v0 = seller.nativeUsd ? await seller.nativeUsd(p.walletId, p.chain).catch(() => null) : null;
        try {
          const tx = await seller.sell(p.walletId, p.token, p.chain, bal);
          const v1 = v0 !== null && seller.nativeUsd ? await seller.nativeUsd(p.walletId, p.chain).catch(() => null) : null;
          const proceeds = v0 !== null && v1 !== null ? v1 - v0 : null;
          return this.closed(p, reason, proceeds, `tx ${tx.slice(0, 10)}…`);
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      p.selling = false;
      p.nextSellTryAt = this.now() + SELL_RETRY_MS;
      this.save();
      logger.warn({ account: p.label, reason, err: lastErr }, 'FOMO pozycje: sprzedaż nieudana — ponowię za minutę');
      return null;
    } catch (err) {
      p.selling = false;
      p.nextSellTryAt = this.now() + SELL_RETRY_MS;
      this.save();
      logger.warn({ account: p.label, err: err instanceof Error ? err.message : String(err) }, 'FOMO pozycje: błąd sprzedaży');
      return null;
    }
  }

  private closed(p: FomoPosition, reason: string, proceedsUsd: number | null, note: string): FomoClosed {
    delete this.s.open[p.walletId];
    const c: FomoClosed = {
      walletId: p.walletId,
      label: p.label,
      token: p.token,
      openedAt: p.openedAt,
      closedAt: this.now(),
      reason,
      investedUsd: round2(p.investedUsd),
      proceedsUsd: proceedsUsd === null ? null : round2(proceedsUsd),
      resultUsd: proceedsUsd === null ? null : round2(proceedsUsd - p.investedUsd),
      theses: p.theses,
    };
    this.s.closed = [c, ...this.s.closed].slice(0, CLOSED_MAX);
    this.save();
    logger.info({ account: p.label, reason, investedUsd: c.investedUsd, proceedsUsd: c.proceedsUsd, resultUsd: c.resultUsd, theses: p.theses, holdMin: Math.round((c.closedAt - p.openedAt) / 60_000), note }, 'FOMO pozycje: zamknięta');
    return c;
  }

  status(): { open: (FomoPosition & { valueUsd: number | null; pnlPct: number | null })[]; closed: FomoClosed[]; summary: { open: number; investedUsd: number; valueUsd: number; closed: number; resultUsd: number } } {
    const open = Object.values(this.s.open)
      .map((p) => ({ ...p, valueUsd: this.valueUsd(p), pnlPct: p.entryPrice && p.lastPrice ? round2((p.lastPrice / p.entryPrice - 1) * 100) : null }))
      .sort((a, b) => a.sellAt - b.sellAt);
    const closed = this.s.closed.slice(0, 100);
    return {
      open,
      closed,
      summary: {
        open: open.length,
        investedUsd: round2(open.reduce((s, p) => s + p.investedUsd, 0)),
        valueUsd: round2(open.reduce((s, p) => s + (p.valueUsd ?? p.investedUsd), 0)),
        closed: this.s.closed.length,
        resultUsd: round2(this.s.closed.reduce((s, c) => s + (c.resultUsd ?? 0), 0)),
      },
    };
  }
}

const round2 = (v: number) => Math.round(v * 100) / 100;
const fmtPct = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`;
