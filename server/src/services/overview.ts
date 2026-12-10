import { logger } from '../core/logger.ts';

// Zakładka „Overview”: ile dolarów jest na każdym portfelu bota — monety sieci (SOL/BNB), cash (USDC/USDT),
// otwarte pozycje (token calloutów / sesji) i pozostałości (inne tokeny z ceną). Odczyt prosto z łańcucha
// (publiczne RPC, po kolei — limity zapytań), w tle co 15 min albo na żądanie; ostatni wynik zapisany w meta.

const SOL_RPCS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
const BSC_RPCS = ['https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io', 'https://bsc-rpc.publicnode.com'];
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
/** stablecoiny liczone jako cash (adresy EVM małymi literami) */
const CASH: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
  '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d': 'USDC',
  '0x55d398326f99059ff775485246999027b3197955': 'USDT',
};
const REFRESH_MS = 15 * 60_000;
const META_KEY = 'overview.snapshot';

export type OverviewChain = 'solana' | 'bsc';
export type OverviewKind = 'native' | 'cash' | 'position' | 'leftover';
export interface OverviewAsset {
  symbol: string;
  address: string | null;
  amount: number;
  usd: number;
  kind: OverviewKind;
}
export interface OverviewWallet {
  id: number;
  label: string;
  address: string;
  chain: OverviewChain;
  platform: string | null;
  enabled: boolean;
  native: number;
  cash: number;
  positions: number;
  leftovers: number;
  total: number;
  assets: OverviewAsset[];
  error: string | null;
}
export interface OverviewSums {
  native: number;
  nativeAmount: number;
  cash: number;
  positions: number;
  leftovers: number;
  total: number;
  wallets: number;
  withFunds: number;
}
export interface OverviewSnapshot {
  updatedAt: number;
  durationMs: number;
  prices: { SOL: number; BNB: number };
  total: number;
  chains: Record<OverviewChain, OverviewSums>;
  platforms: Record<string, number>;
  wallets: OverviewWallet[];
  unreadable: number;
  unpriced: number;
  positionSymbols: string[];
}
export interface OverviewStatus {
  snapshot: OverviewSnapshot | null;
  running: boolean;
  progress: string | null;
  error: string | null;
}

export interface OverviewDeps {
  wallets: () => { id: number; kind: string; label: string; address: string; enabled: boolean }[];
  platformOf: (address: string) => string | null;
  nativeUsd: (chain: OverviewChain) => Promise<number>;
  /** tokeny otwartych pozycji (token calloutów, token sesji) */
  positionTokens: () => string[];
  /** tokeny BNB Chain do sprawdzenia (tokeny wszystkich sesji + calloutów) */
  evmTokens: () => string[];
  load: () => string | null;
  save: (json: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hexBig = (h: unknown) => (typeof h === 'string' && h.length > 2 ? BigInt(h) : 0n);
const norm = (a: string) => (a.startsWith('0x') ? a.toLowerCase() : a);

async function rpc(urls: string[], body: unknown, tries = 8): Promise<any> {
  let last: unknown = null;
  for (let t = 0; t < tries; t++) {
    try {
      const r = await fetch(urls[t % urls.length]!, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(25_000) });
      if (r.ok) {
        const j: any = await r.json();
        if (Array.isArray(j) ? j.every((x) => x && 'result' in x) : j && 'result' in j) return j;
        last = Array.isArray(j) ? 'niepełna odpowiedź' : (j?.error?.message ?? 'błąd');
      } else last = `HTTP ${r.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
    await sleep(1500 * (t + 1));
  }
  throw new Error(`RPC: ${String(last)}`);
}

/** ceny tokenów z DexScreener (para o największej płynności); klucz = adres (EVM małymi literami) */
async function dexPrices(chain: OverviewChain, addrs: string[]): Promise<Map<string, { price: number; symbol: string }>> {
  const out = new Map<string, { price: number; symbol: string }>();
  for (let i = 0; i < addrs.length; i += 30) {
    const part = addrs.slice(i, i + 30);
    try {
      const r = await fetch(`https://api.dexscreener.com/tokens/v1/${chain}/${part.join(',')}`, { signal: AbortSignal.timeout(20_000) });
      const pairs: any[] = r.ok ? ((await r.json()) as any[]) : [];
      const best = new Map<string, number>();
      for (const p of pairs) {
        const key = norm(String(p?.baseToken?.address ?? ''));
        const price = Number(p?.priceUsd ?? 0);
        const liq = Number(p?.liquidity?.usd ?? 0);
        if (!part.includes(key) || !(price > 0) || liq < (best.get(key) ?? -1)) continue;
        best.set(key, liq);
        out.set(key, { price, symbol: String(p.baseToken.symbol ?? key.slice(0, 6)) });
      }
    } catch {
      // bez ceny — token liczony jako „bez ceny”
    }
    await sleep(400);
  }
  return out;
}

type Raw = { wallet: { id: number; kind: string; label: string; address: string; enabled: boolean }; chain: OverviewChain; native: number; tokens: { address: string; amount: number }[]; error: string | null };

export class OverviewService {
  private snapshot: OverviewSnapshot | null = null;
  private running = false;
  private progress: string | null = null;
  private error: string | null = null;
  private readonly d: OverviewDeps;

  constructor(deps: OverviewDeps) {
    this.d = deps;
    try {
      const raw = deps.load();
      if (raw) this.snapshot = JSON.parse(raw) as OverviewSnapshot;
    } catch {
      this.snapshot = null;
    }
  }

  start(): void {
    setTimeout(() => this.refresh(), 20_000).unref();
    setInterval(() => this.refresh(), REFRESH_MS).unref();
  }

  status(): OverviewStatus {
    return { snapshot: this.snapshot, running: this.running, progress: this.progress, error: this.error };
  }

  /** uruchamia odczyt w tle (nic nie robi, gdy już trwa) */
  refresh(): void {
    if (this.running) return;
    this.running = true;
    this.error = null;
    const t0 = Date.now();
    void this.collect()
      .then((s) => {
        s.durationMs = Date.now() - t0;
        this.snapshot = s;
        this.d.save(JSON.stringify(s));
        logger.info({ total: s.total.toFixed(2), sol: s.chains.solana.total.toFixed(2), bsc: s.chains.bsc.total.toFixed(2), ms: s.durationMs }, 'overview: odczyt sald');
      })
      .catch((e) => {
        this.error = (e as Error).message;
        logger.warn({ err: this.error }, 'overview: odczyt sald nieudany');
      })
      .finally(() => {
        this.running = false;
        this.progress = null;
      });
  }

  private async collect(): Promise<OverviewSnapshot> {
    const all = this.d.wallets();
    const raws: Raw[] = [];

    // ---- BNB Chain: saldo BNB + znane tokeny, jedna paczka zapytań na portfel ----
    const evmTokens = [...new Set([...this.d.evmTokens().map(norm), ...Object.keys(CASH).filter((a) => a.startsWith('0x'))])];
    const dec = new Map<string, number>();
    try {
      const r: any[] = await rpc(BSC_RPCS, evmTokens.map((t, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_call', params: [{ to: t, data: '0x313ce567' }, 'latest'] })));
      for (const x of r) dec.set(evmTokens[x.id]!, Number(hexBig(x.result)) || 18);
    } catch {
      // domyślnie 18 miejsc
    }
    const evm = all.filter((w) => w.kind === 'evm');
    for (const [n, w] of evm.entries()) {
      this.progress = `BNB Chain ${n + 1}/${evm.length}`;
      const body = [{ jsonrpc: '2.0', id: 0, method: 'eth_getBalance', params: [w.address, 'latest'] }, ...evmTokens.map((t, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'eth_call', params: [{ to: t, data: `0x70a08231${w.address.slice(2).toLowerCase().padStart(64, '0')}` }, 'latest'] }))];
      try {
        const r: any[] = await rpc(BSC_RPCS, body);
        const byId = new Map(r.map((x) => [x.id as number, x.result]));
        const tokens: Raw['tokens'] = [];
        evmTokens.forEach((t, i) => {
          const raw = hexBig(byId.get(i + 1));
          if (raw > 0n) tokens.push({ address: t, amount: Number(raw) / 10 ** (dec.get(t) ?? 18) });
        });
        raws.push({ wallet: w, chain: 'bsc', native: Number(hexBig(byId.get(0))) / 1e18, tokens, error: null });
      } catch (e) {
        raws.push({ wallet: w, chain: 'bsc', native: 0, tokens: [], error: (e as Error).message });
      }
      await sleep(250);
    }

    // ---- Solana: SOL paczkami po 100, tokeny SPL po kolei (limit publicznego RPC) ----
    const sol = all.filter((w) => w.kind === 'solana');
    const lamports = new Map<number, number | null>();
    for (let i = 0; i < sol.length; i += 100) {
      const part = sol.slice(i, i + 100);
      try {
        const r = await rpc(SOL_RPCS, { jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [part.map((w) => w.address), { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }] });
        (r.result.value as any[]).forEach((v, k) => lamports.set(part[k]!.id, v ? Number(v.lamports) : 0));
      } catch {
        for (const w of part) lamports.set(w.id, null);
      }
    }
    for (const [n, w] of sol.entries()) {
      this.progress = `Solana ${n + 1}/${sol.length}`;
      const tokens: Raw['tokens'] = [];
      let error: string | null = lamports.get(w.id) === null ? 'nie udało się odczytać SOL' : null;
      for (const programId of TOKEN_PROGRAMS) {
        try {
          const r = await rpc(SOL_RPCS, { jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner', params: [w.address, { programId }, { encoding: 'jsonParsed' }] });
          for (const acc of r.result.value as any[]) {
            const info = acc?.account?.data?.parsed?.info;
            const amount = Number(info?.tokenAmount?.uiAmount ?? 0);
            if (info?.mint && amount > 0) tokens.push({ address: info.mint, amount });
          }
        } catch (e) {
          error = `tokeny: ${(e as Error).message}`;
        }
        await sleep(600);
      }
      raws.push({ wallet: w, chain: 'solana', native: (lamports.get(w.id) ?? 0) / 1e9, tokens, error });
    }

    // ---- ceny ----
    this.progress = 'Ceny tokenów';
    const prices = { SOL: await this.d.nativeUsd('solana').catch(() => 0), BNB: await this.d.nativeUsd('bsc').catch(() => 0) };
    const tokenPrice = new Map<string, { price: number; symbol: string }>();
    for (const chain of ['solana', 'bsc'] as const) {
      const addrs = [...new Set(raws.filter((r) => r.chain === chain).flatMap((r) => r.tokens.map((t) => norm(t.address))))].filter((a) => !CASH[a]);
      for (const [k, v] of await dexPrices(chain, addrs)) tokenPrice.set(k, v);
    }

    // ---- podsumowanie ----
    const positionSet = new Set(this.d.positionTokens().map(norm));
    const emptySums = (): OverviewSums => ({ native: 0, nativeAmount: 0, cash: 0, positions: 0, leftovers: 0, total: 0, wallets: 0, withFunds: 0 });
    const chains: Record<OverviewChain, OverviewSums> = { solana: emptySums(), bsc: emptySums() };
    const platforms: Record<string, number> = {};
    const positionSymbols = new Set<string>();
    let unpriced = 0;
    const wallets: OverviewWallet[] = raws.map((r) => {
      const nativePrice = r.chain === 'solana' ? prices.SOL : prices.BNB;
      const assets: OverviewAsset[] = [];
      if (r.native > 0) assets.push({ symbol: r.chain === 'solana' ? 'SOL' : 'BNB', address: null, amount: r.native, usd: r.native * nativePrice, kind: 'native' });
      for (const t of r.tokens) {
        const key = norm(t.address);
        if (CASH[key]) {
          assets.push({ symbol: CASH[key]!, address: t.address, amount: t.amount, usd: t.amount, kind: 'cash' });
          continue;
        }
        const p = tokenPrice.get(key);
        if (!p) {
          unpriced++;
          continue;
        }
        const usd = t.amount * p.price;
        if (usd < 0.01) continue;
        const kind: OverviewKind = positionSet.has(key) ? 'position' : 'leftover';
        if (kind === 'position') positionSymbols.add(p.symbol);
        assets.push({ symbol: p.symbol, address: t.address, amount: t.amount, usd, kind });
      }
      assets.sort((a, b) => b.usd - a.usd);
      const sum = (k: OverviewKind) => assets.filter((a) => a.kind === k).reduce((s, a) => s + a.usd, 0);
      const w: OverviewWallet = {
        id: r.wallet.id,
        label: r.wallet.label || `Portfel #${r.wallet.id}`,
        address: r.wallet.address,
        chain: r.chain,
        platform: this.d.platformOf(r.wallet.address),
        enabled: r.wallet.enabled,
        native: sum('native'),
        cash: sum('cash'),
        positions: sum('position'),
        leftovers: sum('leftover'),
        total: 0,
        assets,
        error: r.error,
      };
      w.total = w.native + w.cash + w.positions + w.leftovers;
      const c = chains[r.chain];
      c.native += w.native;
      c.nativeAmount += r.native;
      c.cash += w.cash;
      c.positions += w.positions;
      c.leftovers += w.leftovers;
      c.total += w.total;
      c.wallets++;
      if (w.total >= 0.5) c.withFunds++;
      const pk = w.platform ?? 'inne';
      platforms[pk] = (platforms[pk] ?? 0) + w.total;
      return w;
    });
    wallets.sort((a, b) => b.total - a.total);
    return {
      updatedAt: Date.now(),
      durationMs: 0,
      prices,
      total: chains.solana.total + chains.bsc.total,
      chains,
      platforms,
      wallets,
      unreadable: wallets.filter((w) => w.error).length,
      unpriced,
      positionSymbols: [...positionSymbols],
    };
  }
}

export const OVERVIEW_META_KEY = META_KEY;
