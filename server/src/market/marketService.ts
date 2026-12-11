import type { Candle, DataSource, FeedHealth, FlowTrade, MarketAnalysis, MarketSnapshot, TokenInfo, TokenPreview, TokenSearchResult } from '../../../shared/types.ts';
import type { SettingsService } from '../config/settingsService.ts';
import type { ErrorMonitor } from '../core/errorMonitor.ts';
import type { EventBus } from '../core/eventBus.ts';
import { UserError } from '../core/util.ts';
import { ChartCandles, type Tick } from './chartCandles.ts';
import { analyze } from './analyzer.ts';
import { CandleSeries } from './candles.ts';
import { LiveMarketProvider } from './liveProvider.ts';
import { parseTokenInput, type MarketProvider } from './provider.ts';
import { SOLANA } from '../../../shared/types.ts';
import type { ChainRegistry } from '../chains/chainRegistry.ts';
import { SimulatedMarketProvider } from './simulatedProvider.ts';
import type { SolanaRpc } from '../solana/rpc.ts';

/**
 * Feed rynkowy wybranego tokena: cykliczne pobieranie ceny, odświeżanie świec,
 * analiza scenariusza i publikacja zdarzeń. Błędy źródła obniżają status feedu
 * (ok → degraded → down) i wydłużają odstęp między próbami, ale nie zatrzymują procesu.
 */
export class MarketService {
  token: TokenInfo | null = null;
  snapshot: MarketSnapshot | null = null;
  analysis: MarketAnalysis | null = null;
  readonly series = new CandleSeries(60);
  feed: FeedHealth = { status: 'idle', source: null, lastTickAt: null, lastCandleRefreshAt: null, consecutiveErrors: 0, lastError: null };

  readonly live: LiveMarketProvider;
  readonly simulated: SimulatedMarketProvider;
  private chains: ChainRegistry;
  private provider: MarketProvider | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private candleTimer: NodeJS.Timeout | null = null;
  private lastAnalysisEmit = 0;
  private lastTickEmit = 0;
  private hasApiCandles = false;
  private needsFullCandles = false;
  private generation = 0;
  private nativeUsdCache = new Map<string, number>();
  /** ceny z feedu (co marketPollMs) — z nich powstają świece sekundowe na wykresie */
  private ticks: Tick[] = [];
  private chart!: ChartCandles;
  /** ostatnie transakcje rynku (taktyka Kontra), najnowsze na końcu, maks. ~15 min */
  trades: FlowTrade[] = [];
  private tradeIds = new Set<string>();
  private tradeTimer: NodeJS.Timeout | null = null;
  private tradesAt = 0;
  private tradeErrors = 0;
  private ownWallets: () => Set<string> = () => new Set();
  private botTxs: () => Set<string> = () => new Set();

  private bus: EventBus;
  private settings: SettingsService;
  private errors: ErrorMonitor;

  constructor(bus: EventBus, settings: SettingsService, errors: ErrorMonitor, chains: ChainRegistry, rpc?: SolanaRpc) {
    this.bus = bus;
    this.settings = settings;
    this.errors = errors;
    this.chains = chains;
    this.live = new LiveMarketProvider(chains, rpc);
    this.simulated = new SimulatedMarketProvider(
      (chain) => chains.simulatedNativeUsd(chain),
      (chain) => chains.nativeSymbol(chain),
    );
    this.chart = new ChartCandles(this.live, {
      sessionToken: () => this.token,
      sessionSnapshot: () => this.snapshot,
      sessionTicks: () => this.ticks,
      sessionSeries: () => ({ tf: this.series.timeframeSec, bars: this.series.bars }),
      resolve: (address) => this.resolve(address, 'live'),
    });
    bus.on('settings.updated', (s) => {
      if (this.token && s.analysis.timeframeSec !== this.series.timeframeSec) {
        void this.reloadCandles();
      }
    });
  }

  /** Adresy portfeli tego panelu — ich transakcje są oznaczane jako własne (tylko do pokazania w panelu; bot liczy je jak każde inne). */
  /** Podpisy transakcji wykonanych przez bota — takie transakcje nie liczą się do sygnału Kontry. */
  setBotTxs(fn: () => Set<string>): void {
    this.botTxs = fn;
  }

  setOwnWallets(fn: () => Set<string>): void {
    this.ownWallets = fn;
  }

  /** Czy feed transakcji jest świeży (ostatnie udane pobranie nie starsze niż maxAgeSec). */
  tradesFresh(maxAgeSec: number): boolean {
    return this.tradesAt > 0 && Date.now() - this.tradesAt <= maxAgeSec * 1000;
  }

  providerFor(source: DataSource): MarketProvider {
    return source === 'live' ? this.live : this.simulated;
  }

  /**
   * Rozpoznaje token z wklejonego adresu lub linku: adres base58 → Solana, adres 0x… → sieć EVM
   * (dane rzeczywiste: włączona sieć z największą płynnością; symulator: pierwsza włączona sieć EVM).
   */
  async resolve(input: string, source: DataSource): Promise<TokenInfo> {
    const parsed = parseTokenInput(input);
    if (!parsed) throw new UserError('Nieprawidłowy adres tokena — wklej adres kontraktu (Solana lub 0x… dla sieci EVM) albo link do tokena');
    if (parsed.kind === 'solana') return this.providerFor(source).resolveToken(parsed.address, SOLANA);
    if (source === 'live') return this.live.resolveEvmToken(parsed.address);
    const chain = this.chains.enabledEvm()[0];
    if (!chain) throw new UserError('Brak włączonej sieci EVM (Ustawienia → Sieci i połączenia)');
    return this.simulated.resolveToken(parsed.address, chain.key);
  }

  /**
   * Podgląd tokena przed startem sesji: cena, świece i analiza scenariusza — bez uruchamiania feedu i bota.
   * Błąd pobierania ceny lub świec nie blokuje podglądu (zwraca to, co się udało).
   */
  /** Wyszukiwanie tokena po nazwie/symbolu — zawsze w danych rzeczywistych (symulator nie ma listy tokenów). */
  search(query: string): Promise<TokenSearchResult[]> {
    return this.live.search(query);
  }

  /** Świece tylko do wyświetlenia na wykresie, w interwale wybranym przez użytkownika (analiza bota się nie zmienia). */
  chartCandles(input: string, timeframeSec: number): Promise<Candle[]> {
    const parsed = parseTokenInput(input);
    if (!parsed) throw new UserError('Nieprawidłowy adres tokena');
    return this.chart.get(parsed.address, timeframeSec);
  }

  async preview(input: string, source: DataSource): Promise<TokenPreview> {
    const token = await this.resolve(input, source);
    const provider = this.providerFor(source);
    const { analysis: cfg } = this.settings.get();
    const [snapshot, candles] = await Promise.all([provider.fetchSnapshot(token).catch(() => null), provider.fetchCandles(token, cfg.timeframeSec, Math.max(cfg.lookbackCandles * 3, 200)).catch(() => null)]);
    const bars = candles ?? [];
    this.chart.seed(token.address, cfg.timeframeSec, bars);
    const analysis = bars.length ? analyze(bars, cfg, snapshot?.liquidityUsd ?? token.liquidityUsd) : null;
    return { token, snapshot, candles: bars, analysis, timeframeSec: cfg.timeframeSec };
  }

  async start(token: TokenInfo, source: DataSource): Promise<void> {
    this.stop();
    const gen = ++this.generation;
    this.token = token;
    this.provider = this.providerFor(source);
    this.feed = { status: 'degraded', source, lastTickAt: null, lastCandleRefreshAt: null, consecutiveErrors: 0, lastError: null };
    this.series.reset(this.settings.get().analysis.timeframeSec);
    this.snapshot = null;
    this.analysis = null;
    this.ticks = [];
    this.trades = [];
    this.tradeIds.clear();
    this.tradesAt = 0;
    await this.refreshCandles(gen);
    await this.poll(gen);
    this.scheduleCandles(gen);
    void this.pollTrades(gen);
  }

  stop(): void {
    this.generation++;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.candleTimer) clearTimeout(this.candleTimer);
    if (this.tradeTimer) clearTimeout(this.tradeTimer);
    this.pollTimer = null;
    this.candleTimer = null;
    this.tradeTimer = null;
    this.trades = [];
    this.tradeIds.clear();
    this.tradesAt = 0;
    this.provider = null;
    this.token = null;
    this.snapshot = null;
    this.analysis = null;
    this.series.reset(this.series.timeframeSec);
    this.feed = { status: 'idle', source: null, lastTickAt: null, lastCandleRefreshAt: null, consecutiveErrors: 0, lastError: null };
    this.bus.emit('market.feed', this.feed);
  }

  private async reloadCandles(): Promise<void> {
    this.series.reset(this.settings.get().analysis.timeframeSec);
    this.needsFullCandles = true;
    await this.refreshCandles(this.generation);
    this.runAnalysis(true);
  }

  private async refreshCandles(gen: number): Promise<void> {
    if (!this.token || !this.provider) return;
    const { analysis } = this.settings.get();
    try {
      const candles = await this.provider.fetchCandles(this.token, analysis.timeframeSec, Math.max(analysis.lookbackCandles * 3, 200));
      if (gen !== this.generation) return;
      this.hasApiCandles = candles !== null;
      if (candles?.length) {
        const replace = this.feed.lastCandleRefreshAt === null || this.needsFullCandles;
        this.needsFullCandles = false;
        this.series.merge(candles);
        this.chart.seed(this.token.address, analysis.timeframeSec, this.series.bars);
        this.feed.lastCandleRefreshAt = Date.now();
        // pełna seria przy starcie/zmianie interwału, potem tylko ostatnie świece (mniej danych w SSE)
        this.bus.emit('market.candles', { candles: replace ? this.series.bars : this.series.bars.slice(-3), replace });
      }
    } catch (err) {
      this.errors.record('market.candles', err, { level: 'warn', throttleMs: 120_000 });
    }
  }

  private scheduleCandles(gen: number): void {
    if (!this.hasApiCandles || gen !== this.generation) return;
    this.candleTimer = setTimeout(async () => {
      await this.refreshCandles(gen);
      this.scheduleCandles(gen);
    }, this.settings.get().system.candleRefreshSec * 1000);
  }

  private async poll(gen: number): Promise<void> {
    if (!this.token || !this.provider || gen !== this.generation) return;
    const { system } = this.settings.get();
    try {
      const snap = await this.provider.fetchSnapshot(this.token);
      if (gen !== this.generation) return;
      const prevTs = this.snapshot?.ts ?? snap.ts - system.marketPollMs;
      this.snapshot = snap;
      this.nativeUsdCache.set(this.token.chain, snap.solUsd);
      // bez świec z API wolumen świecy szacujemy z bieżącego tempa (wolumen 5 min)
      const volumeDelta = this.hasApiCandles ? 0 : (snap.volume5mUsd / 300) * ((snap.ts - prevTs) / 1000);
      const candle = this.series.ingestTick(snap.ts, snap.priceUsd, Math.max(0, volumeDelta));
      this.ticks.push({ ts: snap.ts, price: snap.priceUsd, vol: Math.max(0, (snap.volume5mUsd / 300) * ((snap.ts - prevTs) / 1000)) });
      if (this.ticks.length > 6000) this.ticks.splice(0, this.ticks.length - 6000);
      const wasDown = this.feed.status !== 'ok';
      this.feed = { ...this.feed, status: 'ok', lastTickAt: snap.ts, consecutiveErrors: 0, lastError: null };
      if (wasDown) this.bus.emit('market.feed', this.feed);
      if (snap.ts - this.lastTickEmit >= 900) {
        this.lastTickEmit = snap.ts;
        this.bus.emit('market.tick', { snapshot: snap, candle: { ...candle } });
      }
      this.runAnalysis(false);
    } catch (err) {
      if (gen !== this.generation) return;
      this.feed.consecutiveErrors++;
      this.feed.lastError = (err as Error).message;
      this.feed.status = this.feed.consecutiveErrors >= 5 ? 'down' : 'degraded';
      this.bus.emit('market.feed', this.feed);
      this.errors.record('market.feed', err, { level: this.feed.status === 'down' ? 'error' : 'warn', throttleMs: 60_000 });
    } finally {
      if (gen === this.generation) {
        const backoff = Math.min(8, 2 ** Math.max(0, this.feed.consecutiveErrors - 1));
        this.pollTimer = setTimeout(() => void this.poll(gen), system.marketPollMs * (this.feed.consecutiveErrors ? backoff : 1));
      }
    }
  }

  /**
   * Transakcje rynku — pobierane tylko, gdy bot używa taktyki Kontra (oszczędza limit GeckoTerminal ~30 zapytań/min,
   * wspólny ze świecami). Dane rzeczywiste tuż po wygaśnięciu cache odpowiedzi (GeckoTerminal ~30 s), symulator co 2 s.
   */
  private async pollTrades(gen: number): Promise<void> {
    if (!this.token || !this.provider || gen !== this.generation) return;
    const { trading } = this.settings.get();
    const live = this.provider.source === 'live';
    let delay = live ? 5000 : 2000;
    if (trading.entryMode === 'counterflow' && this.provider.fetchTrades) {
      try {
        // tryb cichego rynku liczy mniejsze transakcje, więc pobieramy od niższego z progów
        const minUsd = trading.flowQuietEnabled ? Math.min(trading.flowMinTradeUsd, trading.flowQuietMinTradeUsd) : trading.flowMinTradeUsd;
        const batch = await this.provider.fetchTrades(this.token, minUsd);
        if (gen !== this.generation) return;
        if (batch) {
          if (batch.nextPollMs) delay = batch.nextPollMs;
          const own = this.ownWallets();
          const botTx = this.botTxs();
          const fresh: FlowTrade[] = [];
          for (const t of batch.trades) {
            if (this.tradeIds.has(t.id)) continue;
            this.tradeIds.add(t.id);
            fresh.push({ ...t, own: own.has(t.wallet), bot: !!t.tx && botTx.has(t.tx) });
          }
          fresh.sort((a, b) => a.ts - b.ts);
          const first = this.tradesAt === 0;
          this.trades.push(...fresh);
          this.trades.sort((a, b) => a.ts - b.ts);
          const cutoff = Date.now() - 15 * 60_000;
          if (this.trades.length && this.trades[0]!.ts < cutoff) {
            const keep = this.trades.filter((t) => t.ts >= cutoff);
            for (const t of this.trades) if (t.ts < cutoff) this.tradeIds.delete(t.id);
            this.trades = keep;
          }
          if (this.trades.length > 2000) this.trades.splice(0, this.trades.length - 2000);
          this.tradesAt = Date.now();
          this.tradeErrors = 0;
          if (first || fresh.length) this.bus.emit('market.trades', { trades: first ? this.trades.slice(-60) : fresh.slice(-60), replace: first });
        }
      } catch (err) {
        this.errors.record('market.trades', err, { level: 'warn', throttleMs: 120_000 });
        // limit GeckoTerminal (429) albo awaria: coraz dłuższa przerwa (do 16× podstawy), potem powrót do normy
        this.tradeErrors = Math.min(4, this.tradeErrors + 1);
        delay *= 2 ** this.tradeErrors;
      }
    }
    if (gen === this.generation) this.tradeTimer = setTimeout(() => void this.pollTrades(gen), delay);
  }

  private runAnalysis(force: boolean): void {
    const now = Date.now();
    this.analysis = analyze(this.series.bars, this.settings.get().analysis, this.snapshot?.liquidityUsd ?? 0, now);
    if (force || now - this.lastAnalysisEmit >= 2000) {
      this.lastAnalysisEmit = now;
      this.bus.emit('market.analysis', this.analysis);
    }
  }

  /** Analiza na żądanie (np. po zmianie progów w panelu). */
  reanalyze(): MarketAnalysis | null {
    if (!this.token) return null;
    this.runAnalysis(true);
    return this.analysis;
  }

  isFresh(maxAgeSec: number): boolean {
    return !!this.snapshot && Date.now() - this.snapshot.ts <= maxAgeSec * 1000;
  }

  candles(): Candle[] {
    return this.series.bars;
  }

  /**
   * Kurs waluty natywnej w USD (domyślnie sieci bieżącego tokena): z feedu, potem z DexScreener,
   * na końcu wartość z symulatora.
   */
  async getNativeUsd(chain = this.token?.chain ?? SOLANA): Promise<number> {
    if (this.snapshot && this.token?.chain === chain && Date.now() - this.snapshot.ts < 120_000) return this.snapshot.solUsd;
    if (this.feed.source === 'simulated' && this.token?.chain === chain) return this.chains.simulatedNativeUsd(chain);
    try {
      const v = await this.live.getNativeUsd(chain);
      this.nativeUsdCache.set(chain, v);
      return v;
    } catch (err) {
      this.errors.record('market.nativeusd', err, { level: 'warn', throttleMs: 300_000 });
      return this.nativeUsdCache.get(chain) ?? this.chains.simulatedNativeUsd(chain);
    }
  }

  /** Synchroniczny kurs waluty natywnej bieżącego tokena (ostatnia znana wartość). */
  /** kurs waluty natywnej podanej sieci z pamięci (bez zapytania) — sesja BNB nie może być liczona po kursie SOL */
  nativeUsdNow(chain: string): number {
    if (this.snapshot && this.token?.chain === chain) return this.snapshot.solUsd;
    return this.nativeUsdCache.get(chain) ?? this.chains.simulatedNativeUsd(chain);
  }

  solUsdNow(): number {
    const chain = this.token?.chain ?? SOLANA;
    return this.snapshot?.solUsd ?? this.nativeUsdCache.get(chain) ?? this.chains.simulatedNativeUsd(chain);
  }
}
