import { SOLANA, type Candle, type MarketSnapshot, type TokenInfo, type TokenSearchResult } from '../../../shared/types.ts';
import type { ChainRegistry } from '../chains/chainRegistry.ts';
import { RetryableError, UserError, fetchJson, sleep } from '../core/util.ts';
import { WSOL_MINT, type MarketProvider, type RawTrade, type TradesBatch } from './provider.ts';
import type { SolanaRpc } from '../solana/rpc.ts';
import { PumpCurveReader, type PumpCurveState } from './pumpCurve.ts';

const DEX = 'https://api.dexscreener.com/latest/dex';
const GECKO = 'https://api.geckoterminal.com/api/v2/networks';
const STABLES = ['USDC', 'USDT', 'USDG', 'DAI', 'USDC.E', 'USDBC'];

interface DexPair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; symbol: string };
  priceNative?: string;
  priceUsd?: string;
  txns?: { m5?: { buys: number; sells: number } };
  volume?: { m5?: number; h1?: number; h24?: number };
  priceChange?: { m5?: number; h1?: number };
  liquidity?: { usd?: number };
  marketCap?: number;
  fdv?: number;
  info?: { imageUrl?: string };
  pairCreatedAt?: number;
}

const GECKO_TF: Record<number, [string, number]> = {
  60: ['minute', 1],
  300: ['minute', 5],
  900: ['minute', 15],
  3600: ['hour', 1],
  14400: ['hour', 4],
  43200: ['hour', 12],
  86400: ['day', 1],
};
// interwały sekundowe GeckoTerminal są tylko w płatnym planie — budujemy je z własnego feedu cen (chartCandles)

/**
 * Wspólna kolejka zapytań do GeckoTerminal (darmowy limit ~30/min dla całej aplikacji: bot, wykres, podgląd).
 * Zapytania idą po kolei z odstępem; po 429 albo awarii robimy przerwę i ponawiamy (maks. 2 razy).
 */
const GECKO_GAP_MS = 2200;
let geckoQueue: Promise<unknown> = Promise.resolve();
let geckoNextAt = 0;
function geckoGate<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const wait = geckoNextAt - Date.now();
      if (wait > 0) await sleep(wait);
      geckoNextAt = Date.now() + GECKO_GAP_MS;
      try {
        return await fn();
      } catch (err) {
        if (!(err instanceof RetryableError) || attempt >= 2) throw err;
        geckoNextAt = Date.now() + (/429/.test(err.message) ? 6000 : 2500) * (attempt + 1);
      }
    }
  };
  const p = geckoQueue.then(run, run);
  geckoQueue = p.catch(() => undefined);
  return p;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/**
 * Za ile ms odpowiedź w cache CDN wygaśnie (GeckoTerminal: s-maxage=30 + nagłówek Age). Wcześniejsze zapytanie
 * zwróci te same dane i tylko zużyje limit, więc następne pobranie planujemy tuż po wygaśnięciu (4–35 s).
 */
export function cacheRefreshMs(h: Headers): number | undefined {
  const cc = h.get('cache-control') ?? '';
  const m = /s-maxage=(\d+)/.exec(cc) ?? /max-age=(\d+)/.exec(cc);
  if (!m) return undefined;
  const left = Number(m[1]) - (Number(h.get('age')) || 0);
  return Math.min(35_000, Math.max(4000, left * 1000 + 1500));
}

/** Krzywa pump.fun: wirtualnie 30 SOL × 1,073 mld tokenów na starcie (stały iloczyn rezerw). */
const PUMP_CURVE_K = 30 * 1_073_000_000;

/**
 * Płynność pary w USD. Dla tokenów na krzywej pump.fun DexScreener jej nie podaje — wtedy szacunek z ceny:
 * wirtualne SOL = √(cena w SOL × k), realne = wirtualne − 30, płynność liczona jak w AMM (obie strony = 2 × SOL).
 */
export function pairLiquidityUsd(p: Pick<DexPair, 'dexId' | 'liquidity' | 'priceNative' | 'priceUsd'>): number {
  if (typeof p.liquidity?.usd === 'number') return p.liquidity.usd;
  const native = Number(p.priceNative ?? 0);
  const usd = Number(p.priceUsd ?? 0);
  if (p.dexId === 'pumpfun' && native > 0 && usd > 0) {
    const realSol = Math.max(0, Math.sqrt(native * PUMP_CURVE_K) - 30);
    return Math.round(2 * realSol * (usd / native));
  }
  return 0;
}
const liq = pairLiquidityUsd;

/**
 * Dane rzeczywiste dla Solany i sieci EVM: DexScreener (cena/płynność/wolumen)
 * + GeckoTerminal (świece OHLCV). Kurs waluty natywnej z najpłynniejszej pary ze stablecoinem.
 */
export class LiveMarketProvider implements MarketProvider {
  readonly source = 'live' as const;
  private priceCache = new Map<string, { value: number; at: number }>();
  private chains: ChainRegistry;
  /** odczyt krzywej pump.fun z RPC — gdy DexScreener jeszcze nie zna świeżego tokena */
  private pump: PumpCurveReader | null;

  constructor(chains: ChainRegistry, rpc?: SolanaRpc) {
    this.chains = chains;
    this.pump = rpc ? new PumpCurveReader(rpc) : null;
  }

  /** Stan krzywej pump.fun (null = token nie jest na aktywnej krzywej albo brak RPC). */
  private async pumpCurve(address: string): Promise<PumpCurveState | null> {
    if (!this.pump) return null;
    const state = await this.pump.read(address);
    return state && !state.complete ? state : null;
  }

  /** Cena tokena w USD z krzywej pump.fun (null = nie jest na aktywnej krzywej). */
  async pumpPriceUsd(address: string): Promise<number | null> {
    const state = await this.pumpCurve(address);
    if (!state || !(state.priceSol > 0)) return null;
    return state.priceSol * (await this.getNativeUsd(SOLANA));
  }

  /** Token prosto z krzywej pump.fun (on-chain), bez DexScreenera. */
  private async curveToken(address: string): Promise<TokenInfo | null> {
    const state = await this.pumpCurve(address);
    if (!state) return null;
    const [meta, solUsd] = await Promise.all([this.pump!.metadata(address), this.getNativeUsd(SOLANA)]);
    const priceUsd = state.priceSol * solUsd;
    return {
      address,
      chain: SOLANA,
      nativeSymbol: this.chains.nativeSymbol(SOLANA),
      name: meta?.name || address.slice(0, 6),
      symbol: meta?.symbol || address.slice(0, 4).toUpperCase(),
      pairAddress: state.curve,
      dexId: 'pumpfun',
      quoteSymbol: 'SOL',
      url: `https://pump.fun/coin/${address}`,
      priceUsd,
      priceSol: state.priceSol,
      liquidityUsd: Math.round(state.liquiditySol * solUsd),
      volume24hUsd: 0,
      marketCapUsd: priceUsd * state.supply,
    };
  }

  /** Migawka rynku z krzywej pump.fun (bez wolumenu i liczby transakcji — tego krzywa nie przechowuje). */
  private async curveSnapshot(token: TokenInfo): Promise<MarketSnapshot | null> {
    const state = await this.pumpCurve(token.address);
    if (!state || !(state.priceSol > 0)) return null;
    const solUsd = await this.getNativeUsd(SOLANA);
    return {
      ts: Date.now(),
      priceUsd: state.priceSol * solUsd,
      priceSol: state.priceSol,
      solUsd,
      liquidityUsd: Math.round(state.liquiditySol * solUsd),
      volume5mUsd: 0,
      volume1hUsd: 0,
      volume24hUsd: 0,
      buys5m: 0,
      sells5m: 0,
      priceChange5mPct: 0,
      priceChange1hPct: 0,
    };
  }

  /** do kiedy DexScreener uznajemy za niedziałający — wtedy od razu GeckoTerminal, bez czekania na przekroczenie czasu */
  private dexDownUntil = 0;

  private async tokenPairs(address: string): Promise<DexPair[]> {
    if (Date.now() < this.dexDownUntil) {
      const pairs = await this.geckoTokenPairs(address).catch(() => null);
      if (pairs) return pairs;
    }
    try {
      const data = await fetchJson<{ pairs: DexPair[] | null }>(`${DEX}/tokens/${address}`);
      return data.pairs ?? [];
    } catch (err) {
      this.dexDownUntil = Date.now() + 60_000;
      // DexScreener nie odpowiada (np. awaria 09.12: przekroczony czas także spoza serwera) — pary z GeckoTerminal,
      // żeby wklejony CA dało się rozpoznać; gdy i tam nic, zgłaszamy pierwotny błąd
      // pusta lista z GeckoTerminal też się liczy: świeży token pump.fun rozpozna wtedy krzywa on-chain (resolveToken)
      const pairs = await this.geckoTokenPairs(address).catch(() => null);
      if (pairs) return pairs;
      throw err;
    }
  }

  /** Pule tokena z GeckoTerminal w kształcie par DexScreener (zapas, gdy DexScreener nie odpowiada). */
  private async geckoTokenPairs(address: string): Promise<DexPair[]> {
    const evm = /^0x[0-9a-fA-F]{40}$/.test(address);
    const networks: [string, string][] = evm
      ? this.chains.enabledEvm().flatMap((c) => (c.geckoNetwork ? [[c.geckoNetwork, c.key] as [string, string]] : []))
      : [['solana', SOLANA]];
    const out: DexPair[] = [];
    for (const [network, chainId] of networks) {
      type GeckoPool = {
        attributes: {
          address: string;
          base_token_price_usd?: string | null;
          base_token_price_quote_token?: string | null;
          reserve_in_usd?: string | null;
          fdv_usd?: string | null;
          market_cap_usd?: string | null;
          pool_created_at?: string | null;
          volume_usd?: { m5?: string; h1?: string; h24?: string };
          price_change_percentage?: { m5?: string; h1?: string };
          transactions?: { m5?: { buys: number; sells: number } };
        };
        relationships?: { base_token?: { data?: { id: string } }; quote_token?: { data?: { id: string } }; dex?: { data?: { id: string } } };
      };
      type GeckoToken = { id: string; attributes: { address: string; name: string; symbol: string; image_url?: string | null } };
      const get = <T,>(path: string) => geckoGate(() => fetchJson<T>(`${GECKO}/${network}/${path}`, { headers: { accept: 'application/json' } }));
      const data = await get<{ data?: GeckoPool[]; included?: GeckoToken[] }>(`tokens/${address}/pools?include=base_token,quote_token,dex&page=1`);
      let pools = data?.data ?? [];
      const included = [...(data?.included ?? [])];
      // pule spoza listy (np. PancakeSwap Infinity) widać tylko w „top_pools” karty tokena — pobieramy je po kolei
      if (!pools.length) {
        const tok = await get<{ data?: { relationships?: { top_pools?: { data?: { id: string }[] } } } }>(`tokens/${address}`).catch(() => null);
        for (const ref of (tok?.data?.relationships?.top_pools?.data ?? []).slice(0, 3)) {
          const id = ref.id.slice(ref.id.indexOf('_') + 1);
          const one = await get<{ data?: GeckoPool; included?: GeckoToken[] }>(`pools/${id}?include=base_token,quote_token,dex`).catch(() => null);
          if (one?.data) {
            pools = [...pools, one.data];
            included.push(...(one.included ?? []));
          }
        }
      }
      const tokens = new Map(included.map((t) => [t.id, t.attributes]));
      for (const pool of pools) {
        const a = pool.attributes;
        const base = tokens.get(pool.relationships?.base_token?.data?.id ?? '');
        const quote = tokens.get(pool.relationships?.quote_token?.data?.id ?? '');
        if (!base || !quote) continue;
        const dex = pool.relationships?.dex?.data?.id ?? '';
        const num = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? undefined : Number(v));
        out.push({
          chainId,
          dexId: dex === 'pump-fun' ? 'pumpfun' : dex,
          url: `https://www.geckoterminal.com/${network}/pools/${a.address}`,
          pairAddress: a.address,
          baseToken: { address: base.address, name: base.name, symbol: base.symbol },
          quoteToken: { address: quote.address, symbol: quote.symbol },
          priceNative: a.base_token_price_quote_token ?? undefined,
          priceUsd: a.base_token_price_usd ?? undefined,
          txns: a.transactions?.m5 ? { m5: a.transactions.m5 } : undefined,
          volume: { m5: num(a.volume_usd?.m5), h1: num(a.volume_usd?.h1), h24: num(a.volume_usd?.h24) },
          priceChange: { m5: num(a.price_change_percentage?.m5), h1: num(a.price_change_percentage?.h1) },
          liquidity: { usd: num(a.reserve_in_usd) },
          marketCap: num(a.market_cap_usd),
          fdv: num(a.fdv_usd),
          info: base.image_url ? { imageUrl: base.image_url } : undefined,
          pairCreatedAt: a.pool_created_at ? Date.parse(a.pool_created_at) : undefined,
        });
      }
    }
    return out;
  }

  /** Cena tokena w USD z najpłynniejszej pary ze stablecoinem na danej sieci (z cache 60 s). */
  private async tokenUsd(chain: string, address: string): Promise<number> {
    const key = `${chain}:${address.toLowerCase()}`;
    const hit = this.priceCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const pairs = (await this.tokenPairs(address)).filter((p) => p.chainId === chain && same(p.baseToken.address, address) && STABLES.includes(p.quoteToken.symbol.toUpperCase()));
    const best = pairs.sort((a, b) => liq(b) - liq(a))[0];
    const price = Number(best?.priceUsd);
    if (!Number.isFinite(price) || price <= 0) throw new Error(`Nie udało się wycenić ${address} na ${chain}`);
    this.priceCache.set(key, { value: price, at: Date.now() });
    return price;
  }

  async getNativeUsd(chain: string): Promise<number> {
    if (chain === SOLANA) return this.tokenUsd(SOLANA, WSOL_MINT);
    const ref = this.chains.evmConfig(chain)?.nativePriceRef;
    if (!ref) throw new Error(`Brak wyceny waluty natywnej dla sieci ${chain}`);
    const [refChain, refAddress] = ref.split(':') as [string, string];
    return this.tokenUsd(refChain, refAddress);
  }

  /** Kurs waluty natywnej dla pary (Solana: z ceny w SOL, gdy para jest do WSOL). */
  private async nativeUsdFor(pair: DexPair, chain: string): Promise<number> {
    const priceUsd = Number(pair.priceUsd ?? 0);
    const native = Number(pair.priceNative ?? 0);
    if (chain === SOLANA && pair.quoteToken.address === WSOL_MINT && native > 0 && priceUsd > 0) return priceUsd / native;
    return this.getNativeUsd(chain);
  }

  private pickPair(pairs: DexPair[], address: string, chain: string): DexPair | null {
    const own = pairs.filter((p) => p.chainId === chain && same(p.baseToken.address, address));
    if (!own.length) return null;
    const solPairs = chain === SOLANA ? own.filter((p) => p.quoteToken.address === WSOL_MINT) : [];
    const pool = solPairs.length ? solPairs : own;
    return pool.reduce((best, p) => (liq(p) > liq(best) ? p : best));
  }

  private async toToken(pair: DexPair, chain: string): Promise<TokenInfo> {
    const priceUsd = Number(pair.priceUsd ?? 0);
    const nativeUsd = await this.nativeUsdFor(pair, chain);
    return {
      address: pair.baseToken.address,
      chain,
      nativeSymbol: this.chains.nativeSymbol(chain),
      name: pair.baseToken.name,
      symbol: pair.baseToken.symbol,
      pairAddress: pair.pairAddress,
      dexId: pair.dexId,
      quoteSymbol: pair.quoteToken.symbol,
      url: pair.url,
      imageUrl: pair.info?.imageUrl,
      priceUsd,
      priceSol: nativeUsd > 0 ? priceUsd / nativeUsd : 0,
      liquidityUsd: liq(pair),
      volume24hUsd: pair.volume?.h24 ?? 0,
      marketCapUsd: pair.marketCap ?? pair.fdv ?? 0,
    };
  }

  private wrongChainError(pairs: DexPair[], address: string, expected: string): UserError {
    const found = [...new Set(pairs.filter((p) => same(p.baseToken.address, address)).map((p) => p.chainId))];
    if (!found.length) return new UserError('Nie znaleziono tokena na DexScreener (sprawdź adres kontraktu).', 404);
    const symbol = pairs.find((p) => same(p.baseToken.address, address))?.baseToken.symbol ?? '';
    const configured = found.map((c) => this.chains.evmConfig(c)).filter((c) => c && !c.enabled);
    const hint = configured.length
      ? ` Włącz sieć ${configured.map((c) => c!.name).join(', ')} w Ustawienia → Sieci i połączenia.`
      : ' Ta sieć nie jest skonfigurowana — możesz ją dodać w Ustawienia → Sieci i połączenia.';
    return new UserError(`Token ${symbol} jest na sieci: ${found.join(', ')} (oczekiwano: ${expected}).${hint}`, 422);
  }

  /**
   * Wyszukiwanie po nazwie, symbolu lub fragmencie adresu (DexScreener /search).
   * Zwraca tokeny z obsługiwanych sieci (Solana + włączone sieci EVM), po jednym na token — z najpłynniejszej pary.
   */
  async search(query: string, limit = 12): Promise<TokenSearchResult[]> {
    const data = await fetchJson<{ pairs: DexPair[] | null }>(`${DEX}/search?q=${encodeURIComponent(query)}`);
    const allowed = new Set([SOLANA, ...this.chains.enabledEvm().map((c) => c.key)]);
    const best = new Map<string, DexPair>();
    for (const p of data.pairs ?? []) {
      if (!allowed.has(p.chainId)) continue;
      // pomijamy pary, w których szukany token jest tylko walutą kwotowania (np. SOL, USDC)
      if (p.baseToken.address === WSOL_MINT || STABLES.includes(p.baseToken.symbol.toUpperCase())) continue;
      const key = `${p.chainId}:${p.baseToken.address.toLowerCase()}`;
      const cur = best.get(key);
      if (!cur || liq(p) > liq(cur)) best.set(key, p);
    }
    // najpierw obrót z 24 h (trudno go podrobić, w przeciwieństwie do samej płynności), potem płynność
    const vol = (p: DexPair) => p.volume?.h24 ?? 0;
    return [...best.values()]
      .sort((a, b) => vol(b) - vol(a) || liq(b) - liq(a))
      .slice(0, limit)
      .map((p) => ({
        address: p.baseToken.address,
        chain: p.chainId,
        name: p.baseToken.name,
        symbol: p.baseToken.symbol,
        imageUrl: p.info?.imageUrl,
        dexId: p.dexId,
        priceUsd: Number(p.priceUsd ?? 0),
        liquidityUsd: liq(p),
        marketCapUsd: p.marketCap ?? p.fdv ?? 0,
        volume24hUsd: p.volume?.h24 ?? 0,
        createdAt: p.pairCreatedAt ?? null,
      }));
  }

  async resolveToken(address: string, chain: string): Promise<TokenInfo> {
    const pairs = await this.tokenPairs(address);
    const pair = this.pickPair(pairs, address, chain);
    if (!pair) {
      // świeży token pump.fun — DexScreener indeksuje go z opóźnieniem, więc czytamy krzywą z Solany
      if (chain === SOLANA && !pairs.some((p) => same(p.baseToken.address, address))) {
        const curve = await this.curveToken(address).catch(() => null);
        if (curve) return curve;
      }
      throw this.wrongChainError(pairs, address, chain);
    }
    return this.toToken(pair, chain);
  }

  /** Token EVM: wybiera włączoną sieć, na której token ma największą płynność. */
  async resolveEvmToken(address: string): Promise<TokenInfo> {
    const pairs = await this.tokenPairs(address);
    const enabled = new Set(this.chains.enabledEvm().map((c) => c.key));
    const candidates = pairs.filter((p) => enabled.has(p.chainId) && same(p.baseToken.address, address));
    if (!candidates.length) throw this.wrongChainError(pairs, address, [...enabled].join(', ') || 'brak włączonych sieci EVM');
    const best = candidates.reduce((a, b) => (liq(b) > liq(a) ? b : a));
    return this.toToken(this.pickPair(pairs, address, best.chainId)!, best.chainId);
  }

  async fetchSnapshot(token: TokenInfo): Promise<MarketSnapshot> {
    if (token.chain !== SOLANA || token.dexId !== 'pumpfun' || !this.pump) return this.dexSnapshot(token);
    try {
      return await this.dexSnapshot(token);
    } catch (err) {
      // DexScreener nie zna jeszcze pary (albo nie odpowiada) — cena z krzywej on-chain
      const curve = await this.curveSnapshot(token).catch(() => null);
      if (curve) return curve;
      throw err;
    }
  }

  private async dexSnapshot(token: TokenInfo): Promise<MarketSnapshot> {
    const data = await fetchJson<{ pairs?: DexPair[] | null; pair?: DexPair | null }>(`${DEX}/pairs/${token.chain}/${token.pairAddress}`);
    const pair = data.pair ?? data.pairs?.[0];
    if (!pair) throw new Error('DexScreener nie zwrócił danych pary');
    const priceUsd = Number(pair.priceUsd ?? 0);
    if (!(priceUsd > 0)) throw new Error('Brak ceny w odpowiedzi DexScreener');
    const nativeUsd = await this.nativeUsdFor(pair, token.chain);
    return {
      ts: Date.now(),
      priceUsd,
      priceSol: priceUsd / nativeUsd,
      solUsd: nativeUsd,
      liquidityUsd: liq(pair),
      volume5mUsd: pair.volume?.m5 ?? 0,
      volume1hUsd: pair.volume?.h1 ?? 0,
      volume24hUsd: pair.volume?.h24 ?? 0,
      buys5m: pair.txns?.m5?.buys ?? 0,
      sells5m: pair.txns?.m5?.sells ?? 0,
      priceChange5mPct: pair.priceChange?.m5 ?? 0,
      priceChange1hPct: pair.priceChange?.h1 ?? 0,
    };
  }

  /**
   * Ostatnie transakcje na puli tokena (GeckoTerminal, maks. 300 z 24 h, opóźnienie rzędu kilku sekund).
   * Strona transakcji liczona względem naszego tokena: kupno = token trafia do kupującego.
   */
  async fetchTrades(token: TokenInfo, minUsd: number): Promise<TradesBatch | null> {
    const network = token.chain === SOLANA ? 'solana' : this.chains.evmConfig(token.chain)?.geckoNetwork;
    if (!network) return null;
    type GeckoTrade = {
      id: string;
      attributes: {
        block_timestamp: string;
        tx_from_address: string;
        tx_hash?: string;
        to_token_address: string;
        price_from_in_usd: string;
        price_to_in_usd: string;
        volume_in_usd: string;
        is_anomalous?: boolean;
      };
    };
    try {
      const threshold = Math.max(0, minUsd - 0.01);
      let nextPollMs: number | undefined;
      const data = await geckoGate(() =>
        fetchJson<{ data?: GeckoTrade[] }>(`${GECKO}/${network}/pools/${token.pairAddress}/trades?trade_volume_in_usd_greater_than=${threshold}`, {
          headers: { accept: 'application/json;version=20230302' },
          timeoutMs: 10_000,
          onResponse: (res) => (nextPollMs = cacheRefreshMs(res.headers)),
        }),
      );
      const out: RawTrade[] = [];
      for (const t of data.data ?? []) {
        const a = t.attributes;
        if (a.is_anomalous) continue;
        const buy = same(a.to_token_address, token.address);
        const usd = Number(a.volume_in_usd);
        const ts = Date.parse(a.block_timestamp);
        if (!Number.isFinite(usd) || !Number.isFinite(ts)) continue;
        out.push({ id: t.id, ts, side: buy ? 'buy' : 'sell', usd, priceUsd: Number(buy ? a.price_to_in_usd : a.price_from_in_usd) || 0, wallet: a.tx_from_address, tx: a.tx_hash });
      }
      return { trades: out, nextPollMs };
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  }

  async fetchCandles(token: TokenInfo, timeframeSec: number, limit: number): Promise<Candle[] | null> {
    const tf = GECKO_TF[timeframeSec];
    const network = token.chain === SOLANA ? 'solana' : this.chains.evmConfig(token.chain)?.geckoNetwork;
    if (!tf || !network) return null;
    try {
      const data = await geckoGate(() =>
        fetchJson<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`${GECKO}/${network}/pools/${token.pairAddress}/ohlcv/${tf[0]}?aggregate=${tf[1]}&limit=${Math.min(limit, 1000)}&currency=usd&token=base`, {
          headers: { accept: 'application/json;version=20230302' },
          timeoutMs: 10_000,
        }),
      );
      const list = data.data?.attributes?.ohlcv_list ?? [];
      return list
        .map(([time, open, high, low, close, volume]) => ({
          time: Number(time),
          open: Number(open),
          high: Number(high),
          low: Number(low),
          close: Number(close),
          volume: Number(volume),
        }))
        .sort((a, b) => a.time - b.time);
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  }
}
