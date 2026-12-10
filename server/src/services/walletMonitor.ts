import type { Hex } from 'viem';
import { MAIN_WALLET_ID, SOLANA, type EvmWalletInfo, type ExtraWalletInfo, type WalletInfo } from '../../../shared/types.ts';
import type { ChainRegistry } from '../chains/chainRegistry.ts';
import type { SettingsService } from '../config/settingsService.ts';
import type { ErrorMonitor } from '../core/errorMonitor.ts';
import type { EventBus } from '../core/eventBus.ts';
import { errorMessage } from '../core/util.ts';
import { readEvmBalances, type EvmBalances } from '../evm/balances.ts';
import { ERC20_ABI, type EvmClients } from '../evm/evmClients.ts';
import type { MarketService } from '../market/marketService.ts';
import type { SolanaRpc } from '../solana/rpc.ts';
import { readMintInfo, readTokenBalances, type MintInfo } from '../solana/tokenBalances.ts';
import type { AccountService } from './accountService.ts';

/** Sieć, w której pokazujemy salda portfeli EVM, gdy nie ma tokena z sieci EVM. */
const DEFAULT_EVM_CHAIN = 'bsc';
/** Salda tokena (tylko do wyświetlania) wszystkich portfeli odświeżamy najwyżej raz na tyle (jeden odczyt zbiorczy). */
const TOKEN_BALANCE_EVERY_MS = 60_000;
/** Po HTTP 429 przy saldach tokenów: przerwa w tych zapytaniach (podwajana do maks.), żeby nie zalewać RPC, którym idą transakcje. */
const TOKEN_BACKOFF_MIN_MS = 60_000;
const TOKEN_BACKOFF_MAX_MS = 10 * 60_000;

/**
 * Monitor portfeli (tylko odczyt, adresy publiczne): saldo SOL i tokena sesji przez RPC Solany
 * oraz saldo waluty natywnej i tokena na sieci EVM (sieć bieżącego tokena, domyślnie BNB Chain).
 *
 * Oszczędza RPC (to samo RPC wysyła i potwierdza transakcje bota): salda SOL wszystkich portfeli jednym zapytaniem,
 * salda tokenów (wyłącznie informacyjne) rzadko, po kolei i z przerwą po HTTP 429. Saldo waluty natywnej, na którym
 * opiera się ryzyko, jest „nieznane” (null), gdy jest starsze niż limit albo portfel handlował po ostatnim odczycie.
 */
export class WalletMonitor {
  state: WalletInfo = { address: null, solBalance: null, tokenBalance: null, tokenMint: null, solUsd: 0, updatedAt: null, error: null, evm: null, extra: [] };
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private refreshing: Promise<void> | null = null;
  /** ktoś poprosił o odświeżenie w trakcie trwającego — po nim ruszy jeszcze jedno (dane sprzed prośby są nieaktualne) */
  private queued: Promise<void> | null = null;
  /** `${chain}:${walletId}` → chwila STARTU odczytu, z którego pochodzi saldo waluty natywnej */
  private balanceAt = new Map<string, number>();
  /** `${chain}:${walletId}` → kiedy saldo przestało być aktualne (transakcja portfela) */
  private invalidatedAt = new Map<string, number>();
  /** ostatni zbiorczy odczyt sald tokena: dla jakiego minta i kiedy */
  private tokenReadAt: { mint: string; at: number } | null = null;
  /** program tokena i miejsca po przecinku bieżącego minta (zmienia się tylko ze zmianą tokena) */
  private mintInfo: MintInfo | null = null;
  private tokenBackoffUntil = 0;
  private tokenBackoffMs = 0;

  private bus: EventBus;
  private rpc: SolanaRpc;
  private account: AccountService;
  private market: MarketService;
  private settings: SettingsService;
  private errors: ErrorMonitor;
  private chains: ChainRegistry;
  private evmClients: EvmClients;

  constructor(deps: {
    bus: EventBus;
    rpc: SolanaRpc;
    account: AccountService;
    market: MarketService;
    settings: SettingsService;
    errors: ErrorMonitor;
    chains: ChainRegistry;
    evmClients: EvmClients;
  }) {
    this.bus = deps.bus;
    this.rpc = deps.rpc;
    this.account = deps.account;
    this.market = deps.market;
    this.settings = deps.settings;
    this.errors = deps.errors;
    this.chains = deps.chains;
    this.evmClients = deps.evmClients;
  }

  start(): void {
    this.stopped = false;
    const loop = async () => {
      try {
        await this.refresh();
      } catch (err) {
        this.errors.record('wallet.loop', err, { level: 'warn', throttleMs: 300_000 });
      }
      if (!this.stopped) this.timer = setTimeout(loop, this.settings.get().system.walletPollSec * 1000);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Odświeża salda. Zwrócona obietnica kończy się po odczycie, który ZACZĄŁ się po tym wywołaniu — gdy trwa
   * wcześniejszy odczyt, po nim rusza jeszcze jeden (zamiast oddawać dane sprzed np. właśnie wykonanej transakcji).
   * Wiele próśb w trakcie jednego odczytu łączy się w jeden kolejny.
   */
  refresh(): Promise<void> {
    if (!this.refreshing) return this.run();
    if (!this.queued) {
      this.queued = this.refreshing.catch(() => undefined).then(() => {
        this.queued = null;
        return this.run();
      });
    }
    return this.queued;
  }

  private run(): Promise<void> {
    const p = this.doRefresh().finally(() => {
      if (this.refreshing === p) this.refreshing = null;
    });
    this.refreshing = p;
    return p;
  }

  /**
   * Po transakcji portfela: jego saldo waluty natywnej jest nieaktualne do następnego odczytu (który od razu zlecamy).
   * Saldo tokena zostaje na zwykłym, rzadkim cyklu — jest tylko informacyjne, a przy częstym handlu wymuszanie go po
   * każdej transakcji przywracałoby zalew RPC.
   */
  afterTrade(chain: string, walletId: number): Promise<void> {
    this.invalidatedAt.set(`${chain}:${walletId}`, Date.now());
    return this.refresh();
  }

  /** Sieć EVM do monitorowania: sieć bieżącego tokena, a bez niego BNB Chain (gdy włączona) albo pierwsza włączona. */
  private evmChain(): string | null {
    const tokenChain = this.market.token?.chain;
    if (tokenChain && tokenChain !== SOLANA) return tokenChain;
    const enabled = this.chains.enabledEvm();
    return (enabled.find((c) => c.key === DEFAULT_EVM_CHAIN) ?? enabled[0])?.key ?? null;
  }

  /** Mint tokena sesji, jeśli jest na Solanie i na rzeczywistych danych (inaczej salda tokena nie odczytujemy). */
  private solanaMint(): string | null {
    const token = this.market.token;
    return token && token.chain === SOLANA && this.market.feed.source === 'live' ? token.address : null;
  }

  /**
   * Salda tokena wszystkich portfeli Solany (wyłącznie informacyjne — sprzedaż czyta saldo sama, tuż przed transakcją):
   * jeden odczyt zbiorczy (adresy kont tokena liczone lokalnie, `getMultipleAccounts` na 100 portfeli) najwyżej raz na
   * TOKEN_BALANCE_EVERY_MS, nigdy w trakcie przerwy po HTTP 429. `undefined` = nie odczytano teraz (zostają poprzednie).
   */
  private async tokenBalances(mint: string, owners: string[]): Promise<Map<string, number> | undefined> {
    const now = Date.now();
    if (!owners.length || now < this.tokenBackoffUntil) return undefined;
    if (this.tokenReadAt?.mint === mint && now - this.tokenReadAt.at < TOKEN_BALANCE_EVERY_MS) return undefined;
    try {
      if (this.mintInfo?.mint !== mint) this.mintInfo = await readMintInfo(this.rpc, mint);
      const balances = await readTokenBalances(this.rpc, owners, this.mintInfo);
      this.tokenReadAt = { mint, at: now };
      this.tokenBackoffMs = 0;
      return balances;
    } catch (err) {
      if (/HTTP 429/.test(errorMessage(err))) {
        this.tokenBackoffMs = Math.min(TOKEN_BACKOFF_MAX_MS, this.tokenBackoffMs ? this.tokenBackoffMs * 2 : TOKEN_BACKOFF_MIN_MS);
        this.tokenBackoffUntil = Date.now() + this.tokenBackoffMs;
      }
      this.errors.record('wallet.token', err, { level: 'warn', throttleMs: 300_000 });
      return undefined;
    }
  }

  private async solana(
    startedAt: number,
    lamports: Map<string, number> | null,
    lamportsError: string | null,
    tokens: Map<string, number> | undefined,
  ): Promise<Omit<WalletInfo, 'evm' | 'extra'>> {
    const address = this.account.get().walletAddress || null;
    const solUsd = await this.market.getNativeUsd(SOLANA);
    if (!address) return { address: null, solBalance: null, tokenBalance: null, tokenMint: null, solUsd, updatedAt: Date.now(), error: null };
    const mint = this.solanaMint();
    const prevToken = this.state.tokenMint === mint ? this.state.tokenBalance : null;
    if (!lamports) return { ...this.state, address, solUsd, tokenMint: mint, tokenBalance: prevToken, error: lamportsError };
    const tok = mint ? tokens?.get(address) : null;
    this.balanceAt.set(`${SOLANA}:${MAIN_WALLET_ID}`, startedAt);
    return {
      address,
      solBalance: (lamports.get(address) ?? 0) / 1e9,
      tokenBalance: tok === undefined ? prevToken : tok,
      tokenMint: mint,
      solUsd,
      updatedAt: Date.now(),
      error: null,
    };
  }

  private async evm(startedAt: number): Promise<EvmWalletInfo | null> {
    const address = this.account.get().evmWalletAddress;
    const chain = this.evmChain();
    if (!address || !chain) return null;
    const nativeSymbol = this.chains.nativeSymbol(chain);
    const nativeUsd = await this.market.getNativeUsd(chain);
    try {
      const pub = this.evmClients.public(chain);
      const wei = await pub.getBalance({ address: address as Hex });
      const token = this.market.token;
      let tokenBalance: number | null = null;
      if (token && token.chain === chain && this.market.feed.source === 'live') {
        const [raw, dec] = await Promise.all([
          pub.readContract({ address: token.address as Hex, abi: ERC20_ABI, functionName: 'balanceOf', args: [address as Hex] }),
          pub.readContract({ address: token.address as Hex, abi: ERC20_ABI, functionName: 'decimals' }),
        ]);
        tokenBalance = Number(raw) / 10 ** Number(dec);
      }
      this.balanceAt.set(`${chain}:${MAIN_WALLET_ID}`, startedAt);
      return { address, chain, nativeSymbol, nativeBalance: Number(wei) / 1e18, tokenBalance, nativeUsd, error: null };
    } catch (err) {
      this.errors.record('wallet.evm', err, { level: 'warn', throttleMs: 300_000 });
      // poprzednie saldo tylko z TEJ SAMEJ sieci — inaczej saldo np. ETH z Base pokazywałoby się jako BNB
      const prev = this.state.evm?.chain === chain ? this.state.evm : null;
      return { address, chain, nativeSymbol, nativeBalance: prev?.nativeBalance ?? null, tokenBalance: prev?.tokenBalance ?? null, nativeUsd, error: errorMessage(err) };
    }
  }

  /** Dodatkowe portfele handlowe: Solana przez RPC (salda z jednego zapytania), EVM na monitorowanej sieci. */
  private async extras(
    startedAt: number,
    lamports: Map<string, number> | null,
    lamportsError: string | null,
    tokens: Map<string, number> | undefined,
  ): Promise<ExtraWalletInfo[]> {
    const evmChain = this.evmChain();
    const token = this.market.token;
    const liveFeed = this.market.feed.source === 'live';
    const mint = this.solanaMint();
    const out: ExtraWalletInfo[] = [];
    const wallets = this.account.get().tradingWallets;
    // kursy do salda w dolarach w panelu (raz na odczyt; błąd kursu nie psuje sald)
    const priceOf = async (chain: string | null) => (chain ? await this.market.getNativeUsd(chain).catch(() => 0) : 0);
    const solUsd = wallets.some((w) => w.kind === 'solana') ? await priceOf(SOLANA) : 0;
    const evmUsd = wallets.some((w) => w.kind === 'evm') ? await priceOf(evmChain) : 0;
    // salda wszystkich portfeli EVM jednym zapytaniem (Multicall3); null = sieć go nie ma → po kolei, jak niżej
    const evmAddresses = wallets.filter((w) => w.kind === 'evm').map((w) => w.address as Hex);
    let batch: EvmBalances | null = null;
    let batchError: unknown = null;
    if (evmChain && evmAddresses.length) {
      try {
        const evmToken = token && token.chain === evmChain && liveFeed ? (token.address as Hex) : null;
        batch = await readEvmBalances(this.evmClients.public(evmChain), evmAddresses, evmToken);
      } catch (err) {
        batchError = err;
        this.errors.record('wallet.extra', err, { level: 'warn', throttleMs: 300_000 });
      }
    }
    // po kolei, nie równolegle — dziesiątki jednoczesnych zapytań to pewne HTTP 429
    for (const w of wallets) {
      const chain = w.kind === 'solana' ? SOLANA : evmChain;
      const base: ExtraWalletInfo = {
        id: w.id,
        kind: w.kind,
        label: w.label,
        address: w.address,
        chain: chain ?? '',
        nativeSymbol: chain ? this.chains.nativeSymbol(chain) : 'ETH',
        nativeBalance: null,
        nativeUsd: w.kind === 'solana' ? solUsd : evmUsd,
        tokenBalance: null,
        error: null,
      };
      if (!chain) {
        out.push({ ...base, error: 'brak włączonej sieci EVM' });
        continue;
      }
      const prev = this.state.extra.find((x) => x.id === w.id && x.chain === chain);
      if (w.kind === 'solana') {
        if (!lamports) {
          out.push({ ...base, nativeBalance: prev?.nativeBalance ?? null, tokenBalance: prev?.tokenBalance ?? null, error: lamportsError });
          continue;
        }
        this.balanceAt.set(`${SOLANA}:${w.id}`, startedAt);
        const tok = mint ? tokens?.get(w.address) : null;
        out.push({ ...base, nativeBalance: (lamports.get(w.address) ?? 0) / 1e9, tokenBalance: tok === undefined ? (prev?.tokenBalance ?? null) : tok });
        continue;
      }
      // nieudany odczyt zbiorczy (np. HTTP 429): nie dobijamy RPC setkami pojedynczych zapytań
      if (batchError) {
        out.push({ ...base, nativeBalance: prev?.nativeBalance ?? null, tokenBalance: prev?.tokenBalance ?? null, error: errorMessage(batchError) });
        continue;
      }
      const read = batch?.get(w.address.toLowerCase());
      if (read) {
        this.balanceAt.set(`${chain}:${w.id}`, startedAt);
        out.push({ ...base, nativeBalance: read.native, tokenBalance: read.token });
        continue;
      }
      try {
        const pub = this.evmClients.public(chain);
        const wei = await pub.getBalance({ address: w.address as Hex });
        let tokenBalance: number | null = null;
        if (token && token.chain === chain && liveFeed) {
          const [raw, dec] = await Promise.all([
            pub.readContract({ address: token.address as Hex, abi: ERC20_ABI, functionName: 'balanceOf', args: [w.address as Hex] }),
            pub.readContract({ address: token.address as Hex, abi: ERC20_ABI, functionName: 'decimals' }),
          ]);
          tokenBalance = Number(raw) / 10 ** Number(dec);
        }
        this.balanceAt.set(`${chain}:${w.id}`, startedAt);
        out.push({ ...base, nativeBalance: Number(wei) / 1e18, tokenBalance });
      } catch (err) {
        this.errors.record('wallet.extra', err, { level: 'warn', throttleMs: 300_000 });
        out.push({ ...base, nativeBalance: prev?.nativeBalance ?? null, tokenBalance: prev?.tokenBalance ?? null, error: errorMessage(err) });
      }
    }
    return out;
  }

  private async doRefresh(): Promise<void> {
    const startedAt = Date.now();
    // salda SOL portfela głównego i wszystkich dodatkowych — jedno zapytanie getMultipleAccounts zamiast N osobnych
    const acc = this.account.get();
    const solanaAddresses = [acc.walletAddress, ...acc.tradingWallets.filter((w) => w.kind === 'solana').map((w) => w.address)].filter((a): a is string => !!a);
    let lamports: Map<string, number> | null = null;
    let lamportsError: string | null = null;
    if (solanaAddresses.length) {
      try {
        lamports = await this.rpc.getMultipleBalancesLamports(solanaAddresses);
      } catch (err) {
        this.errors.record('wallet.solana', err, { level: 'warn', throttleMs: 300_000 });
        lamportsError = errorMessage(err);
      }
    }
    // salda tokena sesji wszystkich portfeli Solany — jeden odczyt zbiorczy (tylko przy udanym odczycie SOL)
    const mint = this.solanaMint();
    const tokens = mint && lamports ? await this.tokenBalances(mint, solanaAddresses) : undefined;
    const sol = await this.solana(startedAt, lamports, lamportsError, tokens);
    const evm = await this.evm(startedAt);
    const extra = await this.extras(startedAt, lamports, lamportsError, tokens);
    this.state = { ...sol, evm, extra };
    this.bus.emit('wallet.updated', this.state);
  }

  /**
   * Saldo waluty natywnej portfela (0 = główny) na danej sieci; null = nieznane: brak odczytu, odczyt starszy niż
   * 3× interwał odświeżania (min. 90 s) albo sprzed ostatniej transakcji portfela. Na tym saldzie opiera się ryzyko,
   * więc lepiej „nie wiem” (bot wstrzymuje zakupy) niż stara wartość.
   */
  nativeBalance(chain: string, walletId: number = MAIN_WALLET_ID): number | null {
    const key = `${chain}:${walletId}`;
    const at = this.balanceAt.get(key);
    const maxAgeMs = Math.max(90_000, 3 * this.settings.get().system.walletPollSec * 1000);
    if (at === undefined || at < (this.invalidatedAt.get(key) ?? 0) || Date.now() - at > maxAgeMs) return null;
    if (walletId !== MAIN_WALLET_ID) {
      const x = this.state.extra.find((e) => e.id === walletId);
      return x && x.chain === chain ? x.nativeBalance : null;
    }
    if (chain === SOLANA) return this.state.address ? this.state.solBalance : null;
    return this.state.evm?.chain === chain ? this.state.evm.nativeBalance : null;
  }
}
