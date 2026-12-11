// Typy i stałe wspólne dla serwera i panelu.
// Tylko składnia „erasable” (bez enum/namespace), bo serwer uruchamia TS natywnie w Node.

export const BOT_STATES = ['OFFLINE', 'IDLE', 'WATCHING', 'AWAITING_TASK', 'BUYING', 'HOLDING', 'SELLING', 'PAUSED', 'ERROR'] as const;
export type BotState = (typeof BOT_STATES)[number];

export const BOT_STATE_LABELS: Record<BotState, string> = {
  OFFLINE: 'Offline',
  IDLE: 'Idle',
  WATCHING: 'Obserwowanie tokena',
  AWAITING_TASK: 'Oczekiwanie na zadanie',
  BUYING: 'Kupowanie',
  HOLDING: 'Utrzymywanie pozycji',
  SELLING: 'Sprzedawanie',
  PAUSED: 'Wstrzymanie',
  ERROR: 'Błąd',
};

export const SCENARIOS = ['AGGRESSIVE_GROWTH', 'MODERATE_GROWTH', 'VOLATILE_GROWTH', 'BASE_BUILDING', 'STABLE_MARKET', 'HIGH_VOLATILITY', 'DOWNTREND'] as const;
export type Scenario = (typeof SCENARIOS)[number];

export const SCENARIO_LABELS: Record<Scenario, string> = {
  AGGRESSIVE_GROWTH: 'Aggressive Growth',
  MODERATE_GROWTH: 'Moderate Growth',
  VOLATILE_GROWTH: 'Volatile Growth',
  BASE_BUILDING: 'Base Building',
  STABLE_MARKET: 'Stable Market',
  HIGH_VOLATILITY: 'High Volatility',
  DOWNTREND: 'Downtrend',
};

export const PLATFORMS = ['pumpfun', 'gmgn', 'fomo', 'other'] as const;
export type Platform = (typeof PLATFORMS)[number];

export type ExecutionMode = 'paper' | 'live';
export type DataSource = 'live' | 'simulated';
export type SessionStatus = 'running' | 'paused' | 'stopping' | 'stopped' | 'emergency_stopped';
export type OrderSide = 'buy' | 'sell';
export type OrderStatus = 'pending' | 'executing' | 'filled' | 'failed' | 'cancelled';
export type FeedStatus = 'idle' | 'ok' | 'degraded' | 'down';

// ---------- Sieci ----------
//
// UWAGA: pola z sufiksem „Sol” (priceSol, valueSol, costSol, solUsd, Money.sol…) przechowują kwoty
// w walucie natywnej sieci sesji: SOL na Solanie, ETH na Robinhood Chain/Base/Ethereum/Arbitrum, BNB na BSC.
// Symbol waluty jest w `nativeSymbol` (token, sesja, statystyki).

export const SOLANA = 'solana';

export interface EvmChainConfig {
  key: string; // identyfikator sieci w DexScreener, np. „robinhood”
  name: string;
  chainId: number;
  enabled: boolean;
  nativeSymbol: string;
  rpcUrl: string;
  explorerUrl: string;
  geckoNetwork: string; // sieć w GeckoTerminal ('' = świece tylko z ticków)
  nativePriceRef: string; // token do wyceny waluty natywnej, np. „ethereum:0xC02a…” (WETH)
  routerAllowlist: string[]; // kontrakty, do których wolno wysyłać środki/approve (puste = brak ograniczenia)
  paperGasFeeNative: number; // szacowana opłata za transakcję (symulacja i limity ryzyka)
  /** prowizja platformy w symulacji dla tej sieci, % (np. LI.FI na BSC ≈ 0,25); brak = globalna z Ustawień → Handel */
  paperPlatformFeePct?: number;
  gasReserveNative: number; // rezerwa waluty natywnej na opłaty
  simulatedNativeUsd: number; // kurs waluty natywnej w symulatorze
}

export interface EvmConfig {
  lifiBaseUrl: string;
  /** BNB Chain: kupno i sprzedaż wprost przez pule PancakeSwap V2/V3; LI.FI tylko gdy lepszy albo brak puli */
  directDex: boolean;
  chains: EvmChainConfig[];
}

// ---------- Rynek ----------

export interface TokenInfo {
  address: string;
  chain: string; // 'solana' albo klucz sieci EVM
  nativeSymbol: string;
  name: string;
  symbol: string;
  pairAddress: string;
  dexId: string;
  quoteSymbol: string;
  url: string;
  imageUrl?: string;
  priceUsd: number;
  priceSol: number; // cena w walucie natywnej sieci
  liquidityUsd: number;
  volume24hUsd: number;
  marketCapUsd: number;
}

export interface Candle {
  time: number; // sekundy UNIX, początek świecy
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number; // USD
}

export interface MarketSnapshot {
  ts: number; // ms
  priceUsd: number;
  priceSol: number;
  solUsd: number;
  liquidityUsd: number;
  volume5mUsd: number;
  volume1hUsd: number;
  volume24hUsd: number;
  buys5m: number;
  sells5m: number;
  priceChange5mPct: number;
  priceChange1hPct: number;
}

export interface MarketMetrics {
  trendSlopePct: number; // % na świecę (regresja log-ceny)
  trendR2: number;
  direction: 'up' | 'down' | 'flat';
  momentumPct: number; // zmiana ceny w N świecach
  accelerationPct: number; // zmiana momentum
  volatilityPct: number; // odch. std. log-zwrotów na świecę
  amplitudePct: number; // (max high - min low) / średnia cena
  volumeWindowUsd: number;
  volumeRatio: number; // wolumen 2. połowy okna / 1. połowy
  liquidityUsd: number;
  drawdownPct: number; // spadek od szczytu w oknie
}

export interface MarketAnalysis {
  ts: number;
  scenario: Scenario;
  confidence: number; // 0..1
  insufficientData: boolean;
  sampleSize: number;
  metrics: MarketMetrics;
  reasons: string[];
}

export interface FeedHealth {
  status: FeedStatus;
  source: DataSource | null;
  lastTickAt: number | null;
  lastCandleRefreshAt: number | null;
  consecutiveErrors: number;
  lastError: string | null;
}

// ---------- Konfiguracja ----------

export interface TradingConfig {
  minTradeUsd: number;
  maxTradeUsd: number;
  tradeSizing: 'random' | 'fixed';
  fixedTradeUsd: number;
  minHoldSeconds: number;
  maxHoldSeconds: number; // 0 = bez limitu
  takeProfitPct: number; // 0 = wyłączone
  stopLossPct: number; // 0 = wyłączone (respektuje min. czas trzymania)
  trailingStopPct: number; // 0 = wyłączone
  hardStopLossPct: number; // 0 = wyłączone (ignoruje min. czas trzymania)
  entryScenarios: Scenario[];
  exitOnScenarios: Scenario[];
  minConfidence: number;
  /** min. wzrost wolumenu: wolumen w drugiej połowie okna analizy / w pierwszej (np. 1.5 = +50%); 0 = wyłączone */
  minVolumeRatio: number;
  /** min. przewaga kupujących: kupna / sprzedaże w ostatnich 5 min (np. 1.3); 0 = wyłączone */
  minBuySellRatio: number;
  /** skąd sygnał wejścia: scenariusz rynku (analiza świec) albo bieżące transakcje na rynku (kontra) */
  entryMode: EntryMode;
  /** kontra: liczone są transakcje od tej kwoty (USD) — wszystkie, także z portfeli tego panelu */
  flowMinTradeUsd: number;
  /** kontra: okno obserwacji transakcji (s) */
  flowWindowSeconds: number;
  /** kontra: ile transakcji jednej strony w oknie uruchamia reakcję bota */
  flowTriggerCount: number;
  /** kontra: ile razy obrót jednej strony musi przewyższać drugą (np. 1.5) */
  flowDominance: number;
  /** kontra: górna granica losowania przewagi strony; ≤ flowDominance = przewaga stała (bez losowania) */
  flowDominanceMax: number;
  /** kontra, tryb cichego rynku: przy małym ruchu bot sam obniża progi (kwota, liczba z rzędu, dłuższe okno) i bierze mniejszy zysk */
  flowQuietEnabled: boolean;
  /** cichy rynek, gdy w oknie trybu cichego jest mniej transakcji od zwykłego progu kwoty niż tyle */
  flowQuietBelowTrades: number;
  /** cichy rynek: liczone transakcje od tej kwoty (USD) */
  flowQuietMinTradeUsd: number;
  /** cichy rynek: reakcja po tylu transakcjach z rzędu */
  flowQuietTriggerCount: number;
  /** cichy rynek: okno obserwacji (s) — w nim też sprawdzany jest ruch na rynku */
  flowQuietWindowSeconds: number;
  /** kontra: po tylu sekundach bez sygnału bot sam zareaguje na ostatnią znaną transakcję na rynku */
  flowIdleEnabled: boolean;
  /** kontra: próg bezczynności (s) */
  flowIdleSeconds: number;
  maxOpenPositions: number;
  /** Ile pozycji naraz może mieć jeden portfel (0 = bez limitu; 1 = każda pozycja na osobnym portfelu). */
  maxPositionsPerWallet: number;
  buyCooldownSeconds: number;
  /** górna granica losowania odstępu między zakupami; ≤ buyCooldownSeconds = odstęp stały (bez losowania) */
  buyCooldownMaxSeconds: number;
  minLiquidityUsd: number;
  evaluationIntervalSeconds: number;
  slippageBps: number;
  priorityFeeLamports: number;
  paperStartingCapitalUsd: number;
  paperPlatformFeePct: number;
  paperNetworkFeeSol: number;
  paperSlippagePct: number;
  paperAtaRentSol: number;

  // --- Adaptacyjna strategia: master switch ---
  /** włącza adaptacyjne progi, anty-detekcję wzorców i sizing pozycji zależny od zmienności */
  useAdaptiveStrategy?: boolean;                // default false

  // --- Adaptive thresholds ---
  adaptiveVolatilityHigh?: number;               // default 15
  adaptiveVolatilityLow?: number;                // default 4
  adaptiveCooldownMultiplierLowVol?: number;     // default 1.3
  adaptiveCooldownMultiplierHighVol?: number;    // default 0.8
  adaptiveFlowTriggerDecrementHighVol?: number;  // default 1
  adaptiveFlowTriggerIncrementLowVol?: number;   // default 2
  adaptiveFlowDominanceMultiplierHighVol?: number; // default 0.8
  adaptiveFlowDominanceMultiplierLowVol?: number;  // default 1.4
  adaptiveMaxTradeUsdMultiplierHighVolRatio?: number; // default 1.5
  adaptiveMinTradeUsdMultiplierHighVolRatio?: number; // default 0.9
  adaptiveCooldownMultiplierStrongBullish?: number;   // default 0.7
  adaptiveFlowTriggerIncrementBearish?: number;       // default 1
  adaptiveLiquidityMaxPositionRatio?: number;         // default 0.02
  adaptiveIdleThresholdSeconds?: number;              // default 300
  adaptiveIdleMinTrades?: number;                     // default 3

  // --- Anti-pattern detection ---
  antiPatternWindow?: number;                   // default 10
  antiPatternAllBuysSkipProb?: number;          // default 0.3
  antiPatternRegularIntervalSkipProb?: number;  // default 0.6
  antiPatternCvThreshold?: number;              // default 0.15

  // --- Position sizing ---
  positionSizeVolatilityHigh?: number;          // default 20
  positionSizeVolatilityLow?: number;           // default 5
  positionSizeMultiplierHighVol?: number;       // default 0.7
  positionSizeMultiplierLowVol?: number;        // default 1.2

  // --- Multi-portfolio stagger ---
  staggerDelayMultiplier?: number;              // default 0.5

  // --- Backtest ---
  backtestCapitalFraction?: number;             // default 0.1
  /** „Moc” bota w % (25–300, 100 = normalnie): tempo zakupów i udział portfeli; nie zmienia kwot ani limitów */
  botPower?: number;
  /** Włącz cel wolumenu 24h – bot dynamicznie dostosowuje częstotliwość i wielkość transakcji */
  volumeTargetEnabled?: boolean;                // default false
  /** Docelowy wolumen 24h w USD (0 = wyłączone) */
  volumeTargetUsd?: number;                     // default 100000
  /** Maksymalny akceptowalny poślizg (slippage) przy realizacji celu, w % */
  volumeTargetMaxSlippagePct?: number;          // default 0.5
}

export interface RiskConfig {
  maxDeployedUsd: number;
  maxDeployedPctOfEquity: number;
  maxSessionLossUsd: number; // 0 = wyłączone
  maxSessionLossPct: number; // 0 = wyłączone
  /** bezpiecznik: wstrzymaj sesję, gdy cena tokena spadnie o tyle % od szczytu z okna; 0 = wyłączone */
  tokenDropPausePct: number;
  /** z ilu ostatnich minut brany jest szczyt ceny do bezpiecznika */
  tokenDropWindowMin: number;
  maxCostsUsd: number; // prowizje + opłaty sieci + rent; 0 = wyłączone
  maxTradesPerSession: number;
  maxTradesPerHour: number;
  solReserve: number; // SOL zostawiane na opłaty sieci
  onLimitBreach: 'pause' | 'stop_and_liquidate';
  emergencyLiquidate: boolean;
  pauseKeepsHardStop: boolean;
  maxOrderRetries: number;
  errorRecoverySeconds: number;
  maxDataAgeSeconds: number;
}

export interface AnalysisConfig {
  timeframeSec: number;
  lookbackCandles: number;
  momentumBars: number;
  minSamples: number;
  aggressiveSlopePct: number;
  aggressiveMomentumPct: number;
  moderateSlopePct: number;
  volatileGrowthVolPct: number;
  flatSlopePct: number;
  baseMaxAmplitudePct: number;
  baseMinVolumeRatio: number;
  stableMaxVolPct: number;
  highVolPct: number;
  downSlopePct: number;
}

export interface SystemConfig {
  marketPollMs: number;
  candleRefreshSec: number;
  walletPollSec: number;
  equitySnapshotSec: number;
  rpcUrl: string;
  jupiterBaseUrl: string;
  simulatedSolUsd: number;
  resumeAfterRestart: boolean;
  backupIntervalHours: number;
  backupKeep: number;
  maxConcurrentOrders: number;
}

/** Reguły wejścia/wyjścia jednej taktyki Playzone (kwoty i limity ryzyka są wspólne, w „trading”/„risk”). */
export type TacticSet = Pick<
  TradingConfig,
  | 'entryScenarios'
  | 'exitOnScenarios'
  | 'minConfidence'
  | 'minVolumeRatio'
  | 'minBuySellRatio'
  | 'takeProfitPct'
  | 'stopLossPct'
  | 'trailingStopPct'
  | 'minHoldSeconds'
  | 'maxHoldSeconds'
  | 'buyCooldownSeconds'
  | 'buyCooldownMaxSeconds'
  | 'entryMode'
  | 'flowMinTradeUsd'
  | 'flowWindowSeconds'
  | 'flowTriggerCount'
  | 'flowDominance'
  | 'flowDominanceMax'
  | 'flowQuietEnabled'
  | 'flowQuietBelowTrades'
  | 'flowQuietMinTradeUsd'
  | 'flowQuietTriggerCount'
  | 'flowQuietWindowSeconds'
  | 'flowIdleEnabled'
  | 'flowIdleSeconds'
  | 'volumeTargetEnabled'
  | 'volumeTargetUsd'
  | 'volumeTargetMaxSlippagePct'
>;
export const TACTIC_IDS = ['counterflow'] as const;
export type EntryMode = 'scenario' | 'counterflow';

/** Pojedyncza transakcja na rynku tokena (z GeckoTerminal albo symulatora) — „oczy” taktyki Kontra. */
export interface FlowTrade {
  id: string;
  ts: number; // ms
  side: 'buy' | 'sell';
  usd: number;
  priceUsd: number;
  wallet: string;
  /** transakcja z portfela tego panelu (oznaczenie w panelu; bot liczy ją jak każdą inną) */
  own: boolean;
  /** podpis transakcji w sieci (do rozpoznania zleceń samego bota) */
  tx?: string;
  /** zlecenie wykonane przez bota — nie liczy się do sygnału, żeby bot nie reagował sam na siebie */
  bot?: boolean;
}

/** Co bot widzi w oknie obserwacji i jakie poziomy TP/SL wyliczył (taktyka Kontra). */
export interface FlowSummary {
  windowSec: number;
  sells: number;
  buys: number;
  sellUsd: number;
  buyUsd: number;
  signal: 'buy' | 'sell' | null;
  /** co dało sygnał: seria transakcji z rzędu, przewaga obrotu w oknie, albo bezczynność (starszy serwer: brak) */
  trigger?: 'streak' | 'wave' | 'idle' | null;
  /** ostatnie transakcje z rzędu po jednej stronie */
  streak?: { side: 'buy' | 'sell'; count: number; usd: number } | null;
  /** tryb cichego rynku aktywny (niższe progi, ciaśniejszy TP) */
  quiet?: boolean;
  /** ruch na rynku: transakcje od zwykłego progu kwoty w oknie trybu cichego */
  activity?: number;
  /** progi obowiązujące teraz (w cichym trybie obniżone) */
  minTradeUsd?: number;
  triggerCount?: number;
  takeProfitPct: number;
  stopLossPct: number;
  /** zmienność, z której wyliczono poziomy (%) */
  volatilityPct: number;
  /** transakcje do tej chwili bot już wykorzystał (ostatnia reakcja) — nie liczą się ponownie */
  consumedTs: number;
  updatedAt: number;
}
export type TacticId = (typeof TACTIC_IDS)[number];
export type TacticsConfig = Record<TacticId, TacticSet>;

export interface AppSettings {
  trading: TradingConfig;
  risk: RiskConfig;
  analysis: AnalysisConfig;
  system: SystemConfig;
  evm: EvmConfig;
  tactics: TacticsConfig;
  premium: PremiumConfig;
}
export type SettingsSection = keyof AppSettings;

/** Poziom portfela handlowego: zwykłe handlują małymi kwotami (Handel/Ryzyko), premium — własnymi, większymi. */
export const WALLET_TIERS = ['standard', 'premium'] as const;
export type WalletTier = (typeof WALLET_TIERS)[number];
/** Portfele sesji: tylko zwykłe, tylko premium albo oba poziomy naraz (każdy z własnymi kwotami i limitami). */
export const SESSION_WALLET_TIERS = ['standard', 'premium', 'all'] as const;
export type SessionWalletTier = (typeof SESSION_WALLET_TIERS)[number];

/** Osobne kwoty i limity portfeli premium; reszta (wejście, wyjście, czas, limity sesji) jest wspólna ze zwykłymi. */
export interface PremiumConfig {
  minTradeUsd: number;
  maxTradeUsd: number;
  tradeSizing: 'random' | 'fixed';
  fixedTradeUsd: number;
  /** maks. otwartych pozycji naraz na wszystkich portfelach premium */
  maxOpenPositions: number;
  /** 0 = bez limitu */
  maxPositionsPerWallet: number;
  /** maks. kapitał w pozycjach portfeli premium (USD) */
  maxDeployedUsd: number;
}

export interface Preset {
  id: number;
  kind: 'trading' | 'analysis';
  name: string;
  data: unknown;
  createdAt: number;
}

// ---------- Domena handlowa ----------

export interface SessionRecord {
  id: number;
  chain: string;
  nativeSymbol: string;
  tokenAddress: string;
  tokenName: string;
  tokenSymbol: string;
  pairAddress: string;
  mode: ExecutionMode;
  dataSource: DataSource;
  status: SessionStatus;
  startedAt: number;
  endedAt: number | null;
  startCapitalSol: number;
  startCapitalUsd: number;
  startSolUsd: number;
  paperBalanceSol: number;
  rentPaidSol: number;
  summary: SessionStats | null;
  /** portfele, z których handluje sesja (i z których idą callouty): zwykłe, premium albo oba; starsze sesje: brak = zwykłe */
  walletTier?: SessionWalletTier;
}

/** 0 = główny portfel bota danej sieci; > 0 = id dodatkowego portfela handlowego. */
export const MAIN_WALLET_ID = 0;

export interface Position {
  id: number;
  sessionId: number;
  walletId: number;
  status: 'open' | 'closed';
  openedAt: number;
  closedAt: number | null;
  amount: number;
  decimals: number;
  entryPriceSol: number;
  entryPriceUsd: number;
  costSol: number;
  peakPriceSol: number;
  exitPriceSol: number | null;
  exitPriceUsd: number | null;
  proceedsSol: number | null;
  realizedPnlSol: number | null;
  realizedPnlUsd: number | null;
  feesSol: number;
  exitReason: string | null;
  // wyliczane na bieżąco
  markPriceSol?: number;
  unrealizedPnlSol?: number;
  unrealizedPnlUsd?: number;
  unrealizedPnlPct?: number;
}

/**
 * Jakość wykonania transakcji (live, Jupiter): wycena przed wysyłką vs faktycznie uzyskana kwota. Pozwala rozdzielić
 * koszt obrotu na opłatę puli, wpływ na cenę i „poślizg” (różnica wycena → wykonanie: ruch ceny w tym czasie i MEV).
 */
export interface ExecQuality {
  /** pule/DEX-y trasy (np. "Pump.fun Amm") */
  dex: string | null;
  /** surowe kwoty: wejście i oczekiwane wyjście z wyceny, faktyczne wyjście z transakcji */
  quoteIn: string;
  quoteOut: string;
  actualOut: string;
  /** o ile % mniej dostaliśmy niż w wycenie (dodatnie = gorzej) */
  slipPct: number;
  /** opłaty puli z wyceny w walucie natywnej; null = Jupiter jej nie podał */
  feeSol: number | null;
  /** wpływ transakcji na cenę z wyceny (%); null = brak */
  impactPct: number | null;
  /** dopuszczalny poślizg ustawiony dla transakcji (bps) */
  slippageBps: number;
  /** czas od wyceny do potwierdzenia (ms) */
  quoteToFillMs: number;
}

export interface Trade {
  id: number;
  sessionId: number;
  positionId: number;
  side: OrderSide;
  ts: number;
  priceSol: number;
  priceUsd: number;
  amount: number;
  valueSol: number;
  valueUsd: number;
  feeSol: number;
  networkFeeSol: number;
  solUsd: number;
  txSignature: string | null;
  mode: ExecutionMode;
  reason: string;
  tokenSymbol?: string;
  chain?: string;
  nativeSymbol?: string;
  /** jakość wykonania (tylko transakcje live przez Jupiter, od wersji z pomiarem) */
  exec?: ExecQuality | null;
}

/** Dane wysłanej transakcji potrzebne do rozstrzygnięcia jej losu, gdy brak potwierdzenia. */
export interface TxMeta {
  /** EVM: nonce transakcji — po zajęciu go przez inną transakcję ta na pewno już się nie wykona */
  nonce?: number;
  /** Solana: wysokość bloku, po której transakcja (jej blockhash) nie może już trafić do sieci */
  lastValidBlockHeight?: number;
}

export interface Order {
  id: number;
  sessionId: number;
  walletId: number;
  side: OrderSide;
  valueSol: number | null;
  positionId: number | null;
  reason: string;
  status: OrderStatus;
  attempts: number;
  error: string | null;
  txSignature: string | null;
  txMeta: TxMeta | null;
  /**
   * Zlecenie nieudane z transakcją o NIEPEWNYM wyniku (mogła się wykonać): do tej chwili bot sam sprawdza je ponownie,
   * a panel pokazuje je w „Niepewne transakcje”. null = wynik pewny (albo zlecenie bez transakcji).
   */
  recheckUntil: number | null;
  tradeId: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Zlecenie o niepewnym wyniku z danymi do panelu (sieć i token sesji). */
export interface UncertainOrder extends Order {
  chain: string;
  tokenSymbol: string;
  sessionActive: boolean;
  /** w tej chwili trwa automatyczne uzgadnianie z siecią (zlecenie w toku) */
  reconciling: boolean;
}

export type RecheckResult = { result: 'filled' | 'not_executed' | 'unknown'; message: string; order: Order };

export interface EquityPoint {
  ts: number;
  balanceSol: number;
  positionsValueSol: number;
  equitySol: number;
  equityUsd: number;
}

export interface Money {
  sol: number;
  usd: number;
}

export interface SessionStats {
  sessionId: number;
  startCapital: Money;
  currentCapital: Money;
  balance: Money;
  positionsValue: Money;
  realizedPnl: Money;
  unrealizedPnl: Money;
  totalPnl: Money;
  pnlPct: number;
  platformFees: Money;
  networkFees: Money;
  rent: Money;
  totalCosts: Money;
  buys: number;
  sells: number;
  wins: number;
  losses: number;
  totalVolume: Money;
  /** wydane na zakupy / uzyskane ze sprzedaży (składniki wolumenu); brak w podsumowaniach starszych sesji */
  buyVolume?: Money;
  sellVolume?: Money;
  /** część wolumenu z calloutów poza księgą sesji (zakup strony platformy, sprzedaż po calloucie) */
  calloutVolume?: Money;
  /** rozliczenie z księgi (bez sald portfeli, przelewów i zasileń) — źródło wyniku sesji */
  ledger?: SessionLedger;
  avgTrade: Money;
  openPositions: number;
  durationSec: number;
  solUsd: number;
  nativeSymbol?: string;
  /** false = saldo portfeli (live) nieznane — kapitał i wynik są wtedy szacunkiem, limity strat nie są sprawdzane */
  balanceKnown?: boolean;
  /** koszt obrotu: średni wynik zamkniętej pozycji i rozbicie na składniki z pomiaru wykonania */
  execution?: ExecutionSummary;
}

export interface ExecutionSummary {
  /** średni wynik zamkniętej pozycji (kupno + sprzedaż), % kosztu */
  avgRoundTripPct: number | null;
  /** transakcje z pomiarem wykonania */
  measured: number;
  /** średnio o ile % gorzej niż wycena (dodatnie = gorzej) i łączny koszt tego */
  avgSlipPct: number | null;
  slipCost: Money;
  /** średnia opłata puli (% wartości) — null, gdy Jupiter jej nie podaje */
  avgFeePct: number | null;
  /** średni wpływ na cenę z wyceny (%) */
  avgImpactPct: number | null;
  /** średni czas od wyceny do potwierdzenia */
  avgQuoteToFillMs: number | null;
  /** ustawiony poślizg (bps) w ostatniej mierzonej transakcji */
  slippageBps: number | null;
}

export interface BotSnapshot {
  state: BotState;
  since: number;
  previous: BotState | null;
  lastAction: string | null;
  lastError: string | null;
  watchingSince: number | null;
  lastEvaluationAt: number | null;
  lastSignal: string | null;
  /** taktyka Kontra: bieżący przepływ transakcji i dynamiczne TP/SL (brak = inna taktyka albo starszy serwer) */
  flow?: FlowSummary | null;
}

export interface ErrorEntry {
  id: number;
  ts: number;
  level: 'warn' | 'error';
  source: string;
  message: string;
  context: Record<string, unknown> | null;
  acknowledged: boolean;
}

export interface AccountInfo {
  name: string;
  email: string;
  platform: Platform;
  walletAddress: string;
  evmWalletAddress: string;
  secrets: { name: string; isSet: boolean; updatedAt: number | null }[];
  /** Poprzednie portfele bota (klucze zachowane w archiwum po zmianie portfela). */
  archivedWallets: ArchivedWallet[];
  /** Dodatkowe portfele, z których bot może otwierać pozycje (obok głównego). */
  tradingWallets: TradingWallet[];
  /** Dane logowania do pump.fun przypisane do portfeli botów (hasło nigdy nie wraca w tej liście). */
  botLogins?: BotLogin[];
  /** Nazwy i platformy portfeli; klucz = adres małymi literami. */
  walletNames?: Record<string, string>;
  walletSources?: Record<string, string>;
  /** Nazwy użytkowników fomo (profil: fomo.family/<nazwa>); klucz = adres małymi literami. */
  walletFomoUsers?: Record<string, string>;
  /** Grupa portfela w obrębie platformy ('generated' = konta pump.fun wygenerowane hurtowo); klucz = adres małymi literami. */
  walletGroups?: Record<string, string>;
}

export interface BotLogin {
  address: string;
  login: string;
  hasPassword: boolean;
  updatedAt: number;
}

/** Własny szablon tekstu calloutu (zakładka Callout) — publikuje go ręcznie sam użytkownik. */
export interface CalloutTemplate {
  id: number;
  /** sekcja szablonów (własny zestaw szablonów i zdjęć); dotychczasowe = 1 */
  sectionId: number;
  name: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

/** Sekcja calloutów: własny zestaw szablonów i zdjęć. Bot i losowanie w panelu korzystają z aktywnej. */
export interface CalloutSection {
  id: number;
  name: string;
  templates: number;
  images: number;
}

export interface CalloutSections {
  sections: CalloutSection[];
  active: number;
}

export interface TradingWallet {
  id: number;
  kind: WalletKind;
  label: string;
  address: string;
  enabled: boolean;
  /** starszy serwer: brak = zwykły */
  tier?: WalletTier;
  createdAt: number;
}

export type WalletKind = 'solana' | 'evm';

export interface ArchivedWallet {
  id: number;
  kind: WalletKind;
  address: string;
  archivedAt: number;
}

/** Dane profilu bez sekretów i archiwum (zapisywane w tabeli account). */
export type AccountProfile = Omit<AccountInfo, 'secrets' | 'archivedWallets' | 'tradingWallets' | 'botLogins' | 'walletNames' | 'walletSources' | 'walletFomoUsers' | 'walletGroups'>;

export interface WalletInfo {
  address: string | null;
  solBalance: number | null;
  tokenBalance: number | null;
  tokenMint: string | null;
  solUsd: number;
  updatedAt: number | null;
  error: string | null;
  evm: EvmWalletInfo | null;
  /** Salda dodatkowych portfeli handlowych (Solana oraz EVM na monitorowanej sieci). */
  extra: ExtraWalletInfo[];
}

export interface ExtraWalletInfo {
  id: number;
  kind: WalletKind;
  label: string;
  address: string;
  chain: string;
  nativeSymbol: string;
  nativeBalance: number | null;
  /** kurs waluty natywnej w USD (0 = nieznany) — do pokazania salda w dolarach */
  nativeUsd?: number;
  tokenBalance: number | null;
  error: string | null;
}

export interface EvmWalletInfo {
  address: string;
  chain: string;
  nativeSymbol: string;
  nativeBalance: number | null;
  tokenBalance: number | null;
  nativeUsd: number;
  error: string | null;
}

export interface HealthInfo {
  ts: number;
  uptimeSec: number;
  cpuPct: number;
  rssMb: number;
  heapUsedMb: number;
  systemMemUsedPct: number;
  loadAvg: number[];
  eventLoopLagMs: number;
  sseClients: number;
  queueLength: number;
  dbSizeMb: number;
  feed: FeedHealth;
  unacknowledgedErrors: number;
  lastBackupAt: number | null;
}

export interface AppStateSnapshot {
  bot: BotSnapshot;
  session: SessionRecord | null;
  token: TokenInfo | null;
  market: {
    snapshot: MarketSnapshot | null;
    analysis: MarketAnalysis | null;
    candles: Candle[];
    feed: FeedHealth;
    /** ostatnie transakcje rynku (taktyka Kontra) */
    flow?: FlowTrade[];
  };
  positions: Position[];
  trades: Trade[];
  orders: Order[];
  stats: SessionStats | null;
  wallet: WalletInfo;
  health: HealthInfo | null;
  settings: AppSettings;
}

// Zdarzenia przesyłane do panelu przez SSE
export type StreamEvent =
  | { type: 'market.tick'; snapshot: MarketSnapshot; candle: Candle | null }
  | { type: 'market.candles'; candles: Candle[]; replace: boolean }
  | { type: 'market.analysis'; analysis: MarketAnalysis }
  | { type: 'market.feed'; feed: FeedHealth }
  | { type: 'market.trades'; trades: FlowTrade[]; replace: boolean }
  | { type: 'bot.state'; bot: BotSnapshot }
  | { type: 'session.updated'; session: SessionRecord | null; token: TokenInfo | null }
  | { type: 'order.updated'; order: Order }
  | { type: 'trade.executed'; trade: Trade }
  | { type: 'position.updated'; position: Position }
  | { type: 'stats.updated'; stats: SessionStats | null }
  | { type: 'wallet.updated'; wallet: WalletInfo }
  | { type: 'system.health'; health: HealthInfo }
  | { type: 'error'; error: ErrorEntry }
  | { type: 'settings.updated'; settings: AppSettings }
  | { type: 'risk.breach'; reason: string; action: string };

/** Podgląd tokena przed startem sesji: dane rynkowe i analiza bez uruchamiania bota. */
export interface TokenPreview {
  token: TokenInfo;
  snapshot: MarketSnapshot | null;
  candles: Candle[];
  analysis: MarketAnalysis | null;
  timeframeSec: number;
}

/** Wynik wyszukiwania tokena po nazwie lub symbolu (DexScreener). */
export interface TokenSearchResult {
  address: string;
  chain: string;
  name: string;
  symbol: string;
  imageUrl?: string;
  dexId: string;
  priceUsd: number;
  liquidityUsd: number;
  marketCapUsd: number;
  volume24hUsd: number;
  /** ms epoch utworzenia pary, jeśli znane */
  createdAt: number | null;
}

/** Prywatny RPC sieci EVM trzymany w sejfie — panel widzi tylko hosta, nigdy pełnego adresu z kluczem. */
export interface EvmPrivateRpcInfo {
  chain: string;
  host: string;
  updatedAt: number;
}

/** Rozliczenie sesji z księgi: tylko transakcje bota i callouty — bez przelewów, zasileń kont i mostów. USD z chwili transakcji. */
export interface SessionLedger {
  chain: string;
  nativeSymbol: string;
  /** wolumen łącznie = bot (zakupy + sprzedaże) + callouty poza księgą sesji */
  volumeUsd: number;
  botVolumeUsd: number;
  calloutVolumeUsd: number;
  buysUsd: number;
  sellsUsd: number;
  trades: number;
  buys: number;
  sells: number;
  positionsOpened: number;
  positionsClosed: number;
  positionsOpen: number;
  wins: number;
  calloutsPosted: number;
  calloutsByPlatform: Record<string, number>;
  /** bieżąca wartość otwartych pozycji */
  openValueUsd: number;
  /** handel przed kosztami: sprzedaże + wartość otwartych − zakupy */
  tradingUsd: number;
  gasUsd: number;
  rentUsd: number;
  /** prowizje platformy (informacyjnie — są już w kwotach transakcji) */
  platformFeesUsd: number;
  calloutBuyUsd: number;
  calloutSellUsd: number;
  /** w tym: tokeny spoza pozycji sprzedane razem z nią (kupione przez platformę pod callout, resztki) */
  extraTokensUsd: number;
  /** zwrot ze sprzedaży po calloutach − zakupy pod callouty przez platformę */
  calloutNetUsd: number;
  /** koszty: gas + rent + strata na calloutach */
  costsUsd: number;
  /** wynik sesji = handel − gas − rent + saldo calloutów */
  resultUsd: number;
  resultNative: number;
  durationSec: number;
}

export type AdvancedRange = '1h' | '3h' | '12h' | '24h' | '7d' | '30d' | 'all';

export interface LedgerTotals {
  volumeUsd: number;
  botVolumeUsd: number;
  calloutVolumeUsd: number;
  trades: number;
  positionsOpened: number;
  calloutsPosted: number;
  /** handel przed gasem (pozycje zamknięte w okresie) */
  tradingUsd: number;
  gasUsd: number;
  calloutNetUsd: number;
  /** wynik = handel − gas + saldo calloutów */
  resultUsd: number;
}

export interface AdvancedStats {
  range: AdvancedRange;
  from: number;
  to: number;
  bucketMs: number;
  totals: LedgerTotals;
  byChain: (LedgerTotals & { chain: string })[];
  byPlatform: { platform: string; posted: number; failed: number; volumeUsd: number; netUsd: number }[];
  series: { ts: number; totals: LedgerTotals }[];
  sessions: { id: number; tokenSymbol: string; chain: string; startedAt: number; endedAt: number | null; status: string; ledger: SessionLedger }[];
}
