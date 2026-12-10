import path from 'node:path';
import { env } from './config/env.ts';
import { SettingsService } from './config/settingsService.ts';
import { ErrorMonitor } from './core/errorMonitor.ts';
import { EventBus } from './core/eventBus.ts';
import { logger, sanitize } from './core/logger.ts';
import { errorMessage } from './core/util.ts';
import { Db } from './db/database.ts';
import { Repository } from './db/repository.ts';
import { BotEngine, Coordinator, Ledger, OrderQueue, RiskManager } from './engine/trading.ts';
import { JupiterExecutor } from './execution/jupiterExecutor.ts';
import { PaperExecutor } from './execution/paperExecutor.ts';
import { MarketService } from './market/marketService.ts';
import { Vault } from './security/vault.ts';
import { AccountService } from './services/accountService.ts';
import { BackupService } from './services/backupService.ts';
import { HealthMonitor } from './services/healthMonitor.ts';
import { ON_DEMAND, PUMP_MIN_POSITION_USD, PumpCalloutManager, tokenHoldingsUsd } from './services/pumpCalloutBrowser.ts';
import { GmgnCalloutManager } from './services/gmgmCalloutBot.ts';
import { FomoCalloutManager } from './services/fomoCalloutBot.ts';
import { StatsService } from './services/statsService.ts';
import { WalletMonitor } from './services/walletMonitor.ts';
import { SolanaRpc } from './solana/rpc.ts';
import { ChainRegistry } from './chains/chainRegistry.ts';
import { EvmClients } from './evm/evmClients.ts';
import { EvmExecutor } from './execution/evmExecutor.ts';
import { FomoUsdcSwapper, USDC_MINT } from './services/fomoUsdc.ts';
import { BNB_CHAIN, BSC_USDC, BnbUsdcSwapper } from './services/bnbUsdc.ts';
import { OVERVIEW_META_KEY, OverviewService } from './services/overview.ts';
import { CalloutImageStore } from './services/calloutImages.ts';
import type { PlatformSeller } from './services/calloutPositionGuard.ts';
import { WSOL_MINT } from './market/provider.ts';
import { CALLOUT_IMAGE_CHANCE } from '../../shared/calloutImages.ts';
import { CalloutAutoPublisher, fomoChainFor, gmgnChainFor, pickRangeUsd } from './services/calloutAuto.ts';

/** Kontener zależności — jedno miejsce, w którym moduły są tworzone i łączone. */
export function createApp(opts: { dbFile?: string } = {}) {
  const dbFile = opts.dbFile ?? path.join(env.dataDir, 'soldesk.db');
  const db = new Db(dbFile);
  db.migrate();
  const repo = new Repository(db);
  const bus = new EventBus();
  const errors = new ErrorMonitor(repo, bus);
  bus.onHandlerError = (event, err) => errors.record(`bus:${event}`, err);

  const settings = new SettingsService(repo, bus, (msg) => logger.warn(msg));
  const vault = Vault.load(env.masterKey, env.dataDir, (msg) => logger.warn(msg));
  const account = new AccountService(repo, vault, settings, errors);
  // adres RPC z kluczem API zapisany jawnie w ustawieniach (starsze wersje) → sejf
  try {
    account.migratePlaintextEvmRpc();
  } catch (err) {
    errors.record('account.evm-rpc', err);
  }
  const rpc = new SolanaRpc(() => account.rpcUrl());
  const chains = new ChainRegistry(settings);
  const evmClients = new EvmClients(chains, (key) => account.evmRpcUrl(key));
  const market = new MarketService(bus, settings, errors, chains, rpc);
  market.setOwnWallets(() => account.ownAddresses());
  // ostatnie transakcje bota (live: podpisy w sieci) — Kontra nie reaguje na własne zlecenia, nawet na cichym rynku
  market.setBotTxs(() => new Set(repo.listTrades({ limit: 500 }).flatMap((t) => (t.txSignature ? [t.txSignature] : []))));
  const stats = new StatsService(repo, market);
  const ledger = new Ledger(repo);

  const paper = new PaperExecutor(market, settings, chains);
  const live = new JupiterExecutor(rpc, settings, (walletId) => account.getKeypair(walletId), () => account.jupiterApiKey());
  const evmLive = new EvmExecutor({ registry: chains, clients: evmClients, settings, getAccount: (walletId) => account.getEvmAccount(walletId), lifiApiKey: () => account.lifiApiKey() });
  const queue = new OrderQueue({
    repo,
    bus,
    errors,
    settings,
    ledger,
    market,
    getExecutor: (session) => {
      if (session.mode === 'paper') return paper;
      if (!env.liveTradingEnabled) throw new Error('Tryb live wyłączony na serwerze');
      return chains.isSolana(session.chain) ? live : evmLive;
    },
  });
  const risk = new RiskManager(settings, repo, chains);
  const wallet = new WalletMonitor({ bus, rpc, account, market, settings, errors, chains, evmClients });

  // engine potrzebuje salda, które zna koordynator — wiązanie przez referencję
  let coordinator: Coordinator | null = null;
  const engine = new BotEngine({
    bus,
    repo,
    settings,
    market,
    queue,
    risk,
    stats,
    errors,
    getBalanceSol: (s) => coordinator?.balanceSol(s) ?? null,
    getWallets: (s) => coordinator?.walletBalances(s) ?? [],
    chains,
  });
  coordinator = new Coordinator({ bus, repo, settings, market, queue, risk, engine, stats, errors, wallet, account, rpc, chains, evmClients });
  const health = new HealthMonitor(bus, repo, market, dbFile);
  const backup = new BackupService(db, repo, settings, errors, env.dataDir);
  // pump.fun: callout wymaga min. $1 tokena w portfelu — saldo z RPC × cena z DexScreener
  // Chrome kont tylko na czas pracy (sprawdzenie, callout, logowanie), potem zamknięty — RAM zależy od liczby kont
  // pracujących naraz, nie od liczby wszystkich kont (patrz ON_DEMAND w pumpCalloutBrowser.ts)
  const lifecycle = ON_DEMAND;
  // zdjęcia z panelu: do każdego posta na pump.fun losowe z szansą CALLOUT_IMAGE_CHANCE (żeby nie było ich we wszystkich)
  const calloutImages = new CalloutImageStore(env.dataDir);
  const pumpCallout = new PumpCalloutManager(env.dataDir, {
    holdingsUsd: (owner, mint) => tokenHoldingsUsd(rpc, owner, mint, (m) => market.live.pumpPriceUsd(m)),
    pickImage: () => calloutImages.pick(CALLOUT_IMAGE_CHANCE, Math.random, repo.activeCalloutSection()),
    lifecycle,
  });
  const gmgnCallout = new GmgnCalloutManager(env.dataDir, { lifecycle }); // osobne konto GMGN dla każdego portfela
  const fomoCallout = new FomoCalloutManager(env.dataDir, { lifecycle }); // osobne konto fomo dla każdego portfela
  // „cash” kont FOMO to USDC — zamiana SOL→USDC na portfelach FOMO, uruchamiana przyciskiem w panelu
  const fomoUsdc = new FomoUsdcSwapper({
    liveEnabled: env.liveTradingEnabled,
    liveSessionActive: () => coordinator?.activeSession()?.mode === 'live',
    findWallet: (id) => {
      const w = repo.getTradingWallet(id);
      if (!w) return null;
      return { id: w.id, kind: w.kind, address: w.address, label: w.label || `Portfel #${w.id}`, source: repo.listWalletMeta().sources[w.address.toLowerCase()] ?? null };
    },
    balanceLamports: (address) => rpc.getBalanceLamports(address),
    swap: (walletId, inputMint, outputMint, amountRaw, slippageBps) => live.swapExactIn(walletId, inputMint, outputMint, amountRaw, slippageBps),
    // pod callout FOMO: cash konta to USDC na jego portfelu Solany (dla portfela BNB — portfel Solany o tej samej nazwie)
    cashWalletFor: (walletId) => {
      const w = repo.getTradingWallet(walletId);
      if (!w) return null;
      const sources = repo.listWalletMeta().sources;
      const name = (w.label || '').trim().toLowerCase();
      const sol =
        w.kind === 'solana'
          ? w
          : repo.listTradingWallets().find((x) => x.kind === 'solana' && sources[x.address.toLowerCase()] === 'fomo' && !!name && (x.label || '').trim().toLowerCase() === name);
      if (!sol || sources[sol.address.toLowerCase()] !== 'fomo') return null;
      return { id: sol.id, address: sol.address, label: sol.label || `Portfel #${sol.id}` };
    },
    usdcBalanceRaw: async (address) => (await rpc.getTokenBalance(address, USDC_MINT)).raw,
    solUsd: () => wallet.state.solUsd,
    // brak SOL na koncie FOMO: dosyłamy USDC z portfela BNB tego samego konta (ta sama nazwa, źródło FOMO)
    evmFunding: async (walletId) => {
      const w = repo.getTradingWallet(walletId);
      if (!w) return null;
      const sources = repo.listWalletMeta().sources;
      const name = (w.label || '').trim().toLowerCase();
      const evm =
        w.kind === 'evm'
          ? w
          : repo.listTradingWallets().find((x) => x.kind === 'evm' && sources[x.address.toLowerCase()] === 'fomo' && !!name && (x.label || '').trim().toLowerCase() === name);
      if (!evm || sources[evm.address.toLowerCase()] !== 'fomo' || !chains.evmConfig(BNB_CHAIN)?.enabled) return null;
      const [balanceWei, nativeUsd] = await Promise.all([evmLive.nativeBalanceWei(BNB_CHAIN, evm.address), market.getNativeUsd(BNB_CHAIN)]);
      return { id: evm.id, label: evm.label || `Portfel #${evm.id}`, balanceWei, nativeUsd };
    },
    bridgeToSolanaUsdc: (evmWalletId, wei, solAddress) => evmLive.bridgeNativeToSolana(evmWalletId, BNB_CHAIN, USDC_MINT, wei, solAddress),
  });

  // BNB → USDC na portfelach BNB (przycisk w Kontach) — pump.fun przyjmuje USDC przy zakupie tokenów z BNB
  const bnbUsdc = new BnbUsdcSwapper({
    liveEnabled: env.liveTradingEnabled,
    liveSessionActive: () => coordinator?.activeSession()?.mode === 'live',
    findWallet: (id) => {
      const w = repo.getTradingWallet(id);
      return w ? { id: w.id, kind: w.kind, address: w.address, label: w.label || `Portfel #${w.id}` } : null;
    },
    balanceWei: (address) => evmLive.nativeBalanceWei(BNB_CHAIN, address),
    swap: (walletId, wei) => evmLive.swapNativeToToken(walletId, BNB_CHAIN, BSC_USDC, wei),
    pairedSolana: (walletId) => {
      const w = repo.getTradingWallet(walletId);
      const name = (w?.label || '').trim().toLowerCase();
      if (!name) return null;
      const s = repo.listTradingWallets().find((x) => x.kind === 'solana' && (x.label || '').trim().toLowerCase() === name);
      return s ? { id: s.id, address: s.address, label: s.label || `Portfel #${s.id}` } : null;
    },
    // natywny SOL w LI.FI = adres programu systemowego
    bridgeSol: (walletId, wei, solAddress) => evmLive.bridgeNativeToSolana(walletId, BNB_CHAIN, '11111111111111111111111111111111', wei, solAddress),
  });

  // ręczny callout: po publikacji sprzedajemy tokeny, które przy publikacji kupiła strona platformy (pump.fun „kup za”,
  // FOMO za USDC) — poza księgą sesji, z portfela handlowego; tylko przy włączonym handlu live
  const calloutSeller: PlatformSeller = {
    balanceRaw: async (walletId, token, chain) => {
      if (!env.liveTradingEnabled) return null;
      const w = repo.getTradingWallet(walletId);
      if (!w) return null;
      if (chains.isSolana(chain)) return w.kind === 'solana' ? (await rpc.getTokenBalance(w.address, token)).raw : null;
      if (w.kind !== 'evm' || !chains.evmConfig(chain)?.enabled) return null;
      return evmLive.tokenBalanceRaw(chain, w.address, token);
    },
    sell: async (walletId, token, chain, amountRaw) => {
      if (chains.isSolana(chain)) return (await live.swapExactIn(walletId, token, WSOL_MINT, amountRaw, settings.get().trading.slippageBps)).signature;
      return evmLive.sellRaw(walletId, chain, token, amountRaw);
    },
    // saldo natywne portfela w USD — przed i po sprzedaży: różnica = ile wróciło (już po opłacie za gaz)
    nativeUsd: async (walletId, chain) => {
      const w = repo.getTradingWallet(walletId);
      if (!w) return null;
      if (chains.isSolana(chain)) {
        if (w.kind !== 'solana' || !(wallet.state.solUsd > 0)) return null;
        return ((await rpc.getBalanceLamports(w.address)) / 1e9) * wallet.state.solUsd;
      }
      if (w.kind !== 'evm' || !chains.evmConfig(chain)?.enabled) return null;
      const [wei, price] = await Promise.all([evmLive.nativeBalanceWei(chain, w.address), market.getNativeUsd(chain)]);
      return price > 0 ? (Number(wei) / 1e18) * price : null;
    },
  };

  // auto-publikacja calloutów na serwerze (wcześniej tylko w otwartej karcie panelu) — services/calloutAuto.ts
  // „Cash” FOMO (USDC na portfelu Solany konta o tej samej nazwie) dla filtra rotacji — odczyt po kolei co 2 min
  const fomoCashUsd = new Map<number, number>();
  const refreshFomoCash = async () => {
    const sources = repo.listWalletMeta().sources;
    const all = repo.listTradingWallets().filter((w) => w.enabled && sources[w.address.toLowerCase()] === 'fomo');
    const solByName = new Map(all.filter((w) => w.kind === 'solana').map((w) => [(w.label || '').trim().toLowerCase(), w] as const));
    for (const w of all.filter((x) => x.kind === 'evm')) {
      const sol = solByName.get((w.label || '').trim().toLowerCase());
      if (!sol) continue;
      try {
        fomoCashUsd.set(w.id, Number((await rpc.getTokenBalance(sol.address, USDC_MINT)).raw) / 1e6);
      } catch {
        // zostaje poprzedni odczyt
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  };
  /** cash FOMO wg adresu portfela BNB konta (małe litery) — dla widoku kont w Calloutach */
  const fomoCash = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [id, v] of fomoCashUsd) {
      const w = repo.getTradingWallet(id);
      if (w) out[w.address.toLowerCase()] = v;
    }
    return out;
  };
  void refreshFomoCash();
  setInterval(() => void refreshFomoCash(), 120_000).unref();
  const loggedInSet = async (list: Promise<{ address: string; status: { state: string } }[]>) => new Set((await list).filter((x) => x.status.state === 'logged_in').map((x) => x.address));
  // FOMO: tylko konta zasilone. FOMO kupuje z „Cash”, brakującą część bot dosyła z BNB konta (zakup zniżany najwyżej do
  // dolnej granicy) — liczymy jedno i drugie; 10.12: konta z $17 cash i $4 BNB wypadały z rotacji
  const fomoFunded = (walletId: number): boolean => {
    const x = wallet.state.extra.find((e) => e.id === walletId);
    const price = x?.nativeUsd || 0;
    const bnbUsd = x && x.nativeBalance !== null && price > 0 ? Math.max(0, (x.nativeBalance - 0.003) * price) : 0;
    const cfg = calloutAuto.getConfig().platforms.fomo;
    const cash = fomoCashUsd.get(walletId) ?? 0;
    // sam „Cash” na dolną kwotę zakupu (strona zniża zakup z 3% zapasu) wystarcza — nic nie trzeba dosyłać z BNB
    return cash * 0.97 >= cfg.buyMinUsd || cash + bnbUsd >= cfg.buyMinUsd * 1.15;
  };
  const calloutAuto = new CalloutAutoPublisher({
    getMeta: (k) => repo.getMeta(k),
    setMeta: (k, v) => repo.setMeta(k, v),
    activeSession: () => coordinator?.activeSession() ?? null,
    tokenSymbol: (s) => repo.getSessionToken(s.id)?.symbol ?? s.tokenSymbol ?? null,
    templates: () => repo.listCalloutTemplates().map((t) => t.body),
    walletsFor: (platform, target) => {
      const sources = repo.listWalletMeta().sources;
      // w sesji: tylko portfele, którymi bot handluje w TEJ sesji (sieć sesji, z kluczem) — konto FOMO ma np. portfel
      // Solany i BNB pod tą samą nazwą; w sesji na Solanie portfel BNB nie może ani kupić, ani mieć pozycji.
      // Bez sesji (wklejony CA): włączone portfele z siecią tokena (Solana albo EVM), wszystkich poziomów
      const pumpOnEvm = platform === 'pumpfun' && target.chain !== 'solana';
      const tradable = target.session && !pumpOnEvm ? coordinator.sessionWalletIds() : null;
      const kind = target.chain === 'solana' || pumpOnEvm ? 'solana' : 'evm';
      return repo
        .listTradingWallets()
        // 10.12 (321larp ×2 w 4 min): w sesji na BNB lista portfeli sesji zawierała też portfel SOLANY tego samego konta FOMO —
        // kolejka brała je jako dwa osobne konta; teraz zawsze tylko portfele w sieci tokena
        .filter((w) => w.enabled && (tradable ? tradable.has(w.id) : true) && w.kind === kind && sources[w.address.toLowerCase()] === platform)
        // pump.fun na tokenie z BNB kupuje pozycję sam, płacąc SOL-em z konta (wymiana międzyłańcuchowa; zrzut 10.12:
        // „Insufficient SOL”, BNB z portfela konta nie jest używane) — losujemy tylko konta z SOL na „kup za” + 10% + 0,01 SOL
        .filter((w) => {
          if (!pumpOnEvm) return true;
          const x = wallet.state.extra.find((e) => e.id === w.id);
          const price = x?.nativeUsd || wallet.state.solUsd;
          if (!x || x.nativeBalance === null || !(price > 0)) return false;
          const need = calloutAuto.getConfig().platforms.pumpfun.buyUsd * 1.1 + 0.01 * price;
          return x.nativeBalance * price >= need;
        })
        // GMGN: bot kupuje pozycję pod callout sam, z salda natywnego portfela (brak „cash” jak przy FOMO) — losujemy
        // tylko konta, które mają na to saldo (górna granica zakresu + 10% + 0,01 natywnej waluty na opłaty); bez tego
        // ruletka trafiała głównie puste portfele i runda kończyła się „żadne konto nie mogło opublikować”
        .filter((w) => {
          if (platform !== 'gmgn') return true;
          const x = wallet.state.extra.find((e) => e.id === w.id);
          const price = x?.nativeUsd || wallet.state.solUsd;
          if (!x || x.nativeBalance === null || !(price > 0)) return false;
          const cfg = calloutAuto.getConfig().platforms.gmgn;
          const need = Math.max(cfg.buyMinUsd, cfg.buyMaxUsd) * 1.1 + 0.01 * price;
          return x.nativeBalance * price >= need;
        })
        // FOMO: tylko konta zasilone (fomoFunded)
        .filter((w) => platform !== 'fomo' || fomoFunded(w.id))
        // GMGN: tylko konta z podłączonym X (lista adresów albo nazw w meta „callout.gmgnX”; brak listy = bez ograniczenia)
        .filter((w) => {
          if (platform !== 'gmgn') return true;
          const raw = repo.getMeta('callout.gmgnX');
          if (!raw) return true;
          try {
            const names = new Set((JSON.parse(raw) as string[]).map((n) => n.trim().toLowerCase()));
            return names.has(w.address.toLowerCase()) || names.has((w.label || '').trim().toLowerCase());
          } catch {
            return true;
          }
        })
        .map((w) => ({ id: w.id, address: w.address, label: w.label || `Portfel #${w.id}`, tier: w.tier ?? 'standard' }));
    },
    resolveToken: async (input) => {
      const t = await market.resolve(input, 'live');
      return { address: t.address, chain: t.chain, symbol: t.symbol, name: t.name };
    },
    openPositionWalletIds: (sid) => new Set(repo.listOpenPositions(sid).map((p) => p.walletId)),
    isSellingNow: (walletId) => coordinator.isSellingNow(walletId),
    buyBlocked: () => coordinator.calloutBuyBlocker(),
    buyFor: (walletId, minUsd) => ({ orderId: coordinator.calloutBuy(walletId, minUsd).id }),
    positionValueUsd: (walletId) => coordinator.positionValueUsd(walletId),
    orderStatus: (id) => {
      const o = repo.getOrder(id);
      return o ? { status: o.status, error: o.error ?? null } : null;
    },
    hold: (id) => queue.holdForCallout(id),
    isHeld: (id) => queue.isHeldForCallout(id),
    // „brak zalogowanych kont” było nieprawdą, gdy konta były zalogowane, tylko bez pieniędzy (10.12, 20:59–21:10)
    noAccountsReason: async (platform, target) => {
      if (platform !== 'fomo') return null;
      const sources = repo.listWalletMeta().sources;
      const kind = target.chain === 'solana' ? 'solana' : 'evm';
      const inSession = target.session ? coordinator.sessionWalletIds() : null;
      const all = repo.listTradingWallets().filter((w) => w.enabled && w.kind === kind && sources[w.address.toLowerCase()] === 'fomo' && (!inSession || inSession.has(w.id)));
      const logged = await loggedInSet(fomoCallout.getAllStatuses(all.map((w) => w.address)));
      if (logged.size === 0) return null;
      const funded = all.filter((w) => logged.has(w.address) && fomoFunded(w.id)).length;
      if (funded > 0) return `konta FOMO ze środkami (${funded}) są teraz zajęte innym calloutem`;
      const min = (calloutAuto.getConfig().platforms.fomo.buyMinUsd * 1.15).toFixed(2);
      return `zalogowanych kont FOMO: ${logged.size}, ale żadne nie ma środków na zakup (potrzeba ok. $${min} w Cash + BNB) — doładuj konta`;
    },
    // po potwierdzonym calloucie bot sprzedaje pozycję, z której publikował (wszystkie otwarte pozycje portfela w sesji)
    sellPositions: (walletId) => {
      const s = coordinator.activeSession();
      if (!s) return [];
      return repo
        .listOpenPositions(s.id)
        .filter((p) => p.walletId === walletId)
        .flatMap((p) => {
          const o = coordinator.calloutSell(p.id);
          return o ? [o.id] : [];
        });
    },
    platformSell: calloutSeller,
    drivers: {
      pumpfun: {
        // pump.fun ma też tokeny z BNB — kupuje je samo (płaci z konta, wymiana międzyłańcuchowa), konto loguje się
        // portfelem Solany
        supports: (chain) => chain === 'solana' || chain === 'bsc',
        loggedIn: (addrs) => loggedInSet(pumpCallout.getAllStatuses(addrs)),
        publish: (addr, s, text, cfg) =>
          pumpCallout.open(addr, { text, tokenAddress: s.tokenAddress, isSolana: s.chain === 'solana', evm: s.chain !== 'solana', buyUsd: cfg.platforms.pumpfun.buyUsd }, null, { auto: true }),
        botBuys: (chain) => chain === 'solana',
        // pump.fun publikuje tylko z portfela z co najmniej $1 tokena — bot kupuje pod callout od razu za kwotę z ustawień
        minPositionUsd: () => PUMP_MIN_POSITION_USD,
        positionBuyUsd: (cfg) => cfg.platforms.pumpfun.buyUsd,
        // bez sesji strona pump.fun sama kupuje za „kup za”, gdy portfel ma mniej niż $1 tokena
        pageBuys: true,
      },
      gmgn: {
        supports: (chain) => gmgnChainFor(chain) !== null,
        loggedIn: (addrs) => loggedInSet(gmgnCallout.getAllStatuses(addrs)),
        publish: (addr, s, text) => gmgnCallout.publish(addr, { tokenAddress: s.tokenAddress, chain: gmgnChainFor(s.chain)!, text }, null, { auto: true }),
        // GMGN wymaga posiadania tokena za próg zależny od tokena (np. 8 USD) — bot kupuje pod callout kwotę z zakresu
        // ustawień (domyślnie 5–10 USD). W sesji kupuje silnik; bez sesji (wklejony CA) bot kupuje sam z portfela konta
        // (natywna waluta → token), a po widocznym calloucie sprzedaje kupione tokeny
        minPositionUsd: (cfg) => cfg.platforms.gmgn.buyMinUsd,
        positionBuyUsd: (cfg) => pickRangeUsd(cfg.platforms.gmgn),
        pageBuys: true,
        fundPlatformBuy: async (walletId, target, cfg) => {
          if (target.session) return null;
          if (!env.liveTradingEnabled) throw new Error('handel live jest wyłączony — bez niego bot nie kupi pozycji pod callout');
          const w = repo.getTradingWallet(walletId);
          if (!w || w.kind !== 'evm' || chains.isSolana(target.chain)) return null;
          const usdAmount = pickRangeUsd(cfg.platforms.gmgn);
          const price = await market.getNativeUsd(target.chain);
          if (!(price > 0)) throw new Error('brak kursu waluty sieci');
          const wei = BigInt(Math.round((usdAmount / price) * 1e6)) * 1_000_000_000_000n;
          const r = await evmLive.swapNativeToToken(walletId, target.chain, target.tokenAddress, wei);
          return { note: ` Bot kupił pozycję pod callout za ok. ${usdAmount.toFixed(2)} USD (${r.hash.slice(0, 10)}…).`, restore: async () => '' };
        },
      },
      fomo: {
        supports: (chain) => fomoChainFor(chain) !== null,
        loggedIn: (addrs) => loggedInSet(fomoCallout.getAllStatuses(addrs)),
        publish: (addr, s, text, cfg) => fomoCallout.publish(addr, { tokenAddress: s.tokenAddress, chain: fomoChainFor(s.chain)!, text, buyUsd: pickRangeUsd(cfg.platforms.fomo), minBuyUsd: cfg.platforms.fomo.buyMinUsd, sellOnPage: cfg.platforms.fomo.sellOnPage && cfg.platforms.fomo.holdMode === 'sell' }, null, { auto: true }),
        // po czasie trzymania („timed”) z włączonym „sprzedawaj na stronie”: Sell → 100% na stronie fomo (do „cash”)
        sellOnPage: (addr, s) => fomoCallout.publish(addr, { tokenAddress: s.tokenAddress, chain: fomoChainFor(s.chain)!, text: '', buyUsd: 0, sellOnly: true }, null, { auto: true }),
        // FOMO pokazuje thesis w feedzie tokena dopiero od ok. 10 USD pozycji — pozycja co najmniej z dolnej granicy
        // zakresu (domyślnie 12–15 USD, publikują portfele premium); gdy bot nie może kupić z portfela SOL, FOMO kupuje
        // pozycję samo (za USDC z konta) — także bez sesji
        minPositionUsd: (cfg) => cfg.platforms.fomo.buyMinUsd,
        positionBuyUsd: (cfg) => pickRangeUsd(cfg.platforms.fomo),
        selfBuys: true,
        pageBuys: true,
        // tokeny z BNB kupuje samo FOMO za cash (USDC) — zakup bota przez LI.FI potrafi mieć ogromny wpływ na cenę
        // (Xanai: 28–95%, pula PancakeSwap Infinity poza zasięgiem LI.FI)
        botBuys: (chain) => chain === 'solana',
        fundPlatformBuy: (walletId, _target, cfg) => fomoUsdc.fundBuy(walletId, Math.max(cfg.platforms.fomo.buyMinUsd, cfg.platforms.fomo.buyMaxUsd), cfg.platforms.fomo.buyMinUsd),
      },
    },
  });

  // zakładka Overview: pełne salda wszystkich portfeli (monety, cash, pozycje, pozostałości) z łańcucha
  const overview = new OverviewService({
    wallets: () => repo.listTradingWallets().map((w) => ({ id: w.id, kind: w.kind, label: w.label || '', address: w.address, enabled: !!w.enabled })),
    platformOf: (address) => repo.listWalletMeta().sources[address.toLowerCase()] ?? null,
    nativeUsd: (chain) => market.getNativeUsd(chain),
    positionTokens: () => [calloutAuto.target()?.tokenAddress, coordinator?.activeSession()?.tokenAddress].filter((a): a is string => !!a),
    evmTokens: () => {
      const list = repo.listSessions(1000).map((s) => s.tokenAddress).filter((a) => a.startsWith('0x'));
      const t = calloutAuto.target()?.tokenAddress;
      return t && t.startsWith('0x') ? [...list, t] : list;
    },
    load: () => repo.getMeta(OVERVIEW_META_KEY),
    save: (json) => repo.setMeta(OVERVIEW_META_KEY, json),
  });
  overview.start();
  return { evmLive, overview, env, db, repo, bus, errors, settings, vault, account, rpc, chains, evmClients, market, stats, queue, risk, wallet, engine, coordinator, health, backup, pumpCallout, gmgnCallout, fomoCallout, fomoUsdc, bnbUsdc, fomoCash, calloutAuto, calloutImages, calloutSeller };
}

export type AppContext = ReturnType<typeof createApp>;

export async function startServices(ctx: AppContext): Promise<void> {
  await ctx.coordinator.init();
  ctx.wallet.start();
  ctx.health.start();
  ctx.backup.start();
  ctx.calloutAuto.start();
  setInterval(() => {
    try {
      ctx.repo.pruneErrors();
    } catch (err) {
      logger.warn({ err: sanitize(errorMessage(err)) }, 'sprzątanie bazy nieudane');
    }
  }, 3600_000).unref();
}

export async function stopServices(ctx: AppContext): Promise<void> {
  ctx.coordinator.shutdown();
  ctx.wallet.stop();
  ctx.health.stop();
  ctx.backup.stop();
  ctx.calloutAuto.stop();
  // przeglądarki calloutów (pump.fun/GMGN/FOMO): bez tego restart serwera (dev: po zmianie kodu) zostawia je
  // osierocone — nadal zalogowane i działające w tle, ale nowy proces o nich nie wie i nie może ich ponownie
  // otworzyć na tym samym profilu (SingletonLock) → panel pokazuje „nieznany stan” zamiast „zalogowany”
  await Promise.all([ctx.pumpCallout.closeAll(), ctx.gmgnCallout.closeAll(), ctx.fomoCallout.closeAll()]);
}