import type { Position, SessionRecord, SessionStats } from '../../../shared/types.ts';
import type { SettingsService } from '../config/settingsService.ts';
import type { Repository } from '../db/repository.ts';
import type { ChainRegistry } from '../chains/chainRegistry.ts';

export type RiskResult = { ok: true; valueSol: number; walletId: number } | { ok: false; reason: string };

/** Portfel dostępny dla zakupu wraz z saldem waluty natywnej (paper: wspólne saldo symulacyjne). */
export interface WalletBalance {
  id: number;
  balanceSol: number | null;
}

interface BuyParams {
  session: SessionRecord;
  usd: number;
  solUsd: number;
  stats: SessionStats;
  openPositions: Position[];
  manual: boolean;
}

/** Limity ryzyka egzekwowane przed każdym zakupem oraz w sposób ciągły. */
export class RiskManager {
  private settings: SettingsService;
  private repo: Repository;
  private chains: ChainRegistry;
  /** Karuzela do wyboru portfela przy remisie w zajętości — bez niej zawsze wygrywałby portfel o najniższym id. */
  private wheel = 0;

  constructor(settings: SettingsService, repo: Repository, chains: ChainRegistry) {
    this.settings = settings;
    this.repo = repo;
    this.chains = chains;
  }

  /** Ciągłe limity sesji. Zwraca powód naruszenia albo null. */
  checkLimits(stats: SessionStats): string | null {
    const r = this.settings.get().risk;
    if (r.maxSessionLossUsd > 0 && stats.totalPnl.usd <= -r.maxSessionLossUsd) {
      return `strata sesji ${stats.totalPnl.usd.toFixed(2)} USD przekroczyła limit ${r.maxSessionLossUsd} USD`;
    }
    if (r.maxSessionLossPct > 0 && stats.pnlPct <= -r.maxSessionLossPct) {
      return `strata sesji ${stats.pnlPct.toFixed(1)}% przekroczyła limit ${r.maxSessionLossPct}%`;
    }
    if (r.maxCostsUsd > 0 && stats.totalCosts.usd >= r.maxCostsUsd) {
      return `koszty ${stats.totalCosts.usd.toFixed(2)} USD osiągnęły limit ${r.maxCostsUsd} USD`;
    }
    return null;
  }

  /**
   * Wybór portfela do zakupu + pełna kontrola ryzyka. Portfel musi mieć wolne miejsce w limicie
   * „pozycji na portfel” (otwarte pozycje + zlecenia kupna w kolejce); najpierw najmniej zajęte,
   * przy remisie kolejny w karuzeli (żeby przy szybkiej rotacji pozycji portfel o najniższym id
   * nie wygrywał za każdym razem). Zwraca pierwszy portfel, który przechodzi wszystkie kontrole (w tym saldo).
   */
  checkBuyOnWallets(p: BuyParams & { wallets: WalletBalance[] }): RiskResult {
    if (p.wallets.length === 0) return { ok: false, reason: 'brak portfela do handlu (Konto i portfel)' };
    const max = this.settings.get().trading.maxPositionsPerWallet;
    const usage = new Map<number, number>();
    const bump = (id: number) => usage.set(id, (usage.get(id) ?? 0) + 1);
    for (const pos of p.openPositions) bump(pos.walletId);
    // zlecenia kupna już w kolejce (innych portfeli z tego samego cyklu albo wcześniejsze, jeszcze nie wykonane) —
    // liczą się do limitów tak samo jak otwarte pozycje, inaczej wiele portfeli naraz mogłoby razem przebić limit,
    // zanim którekolwiek z ich zleceń się wykona (wyścig przy równoległym wykonaniu wielu portfeli)
    const pendingOrders = this.repo.listOrders({ sessionId: p.session.id, statuses: ['pending', 'executing'], limit: 1000 });
    const pendingBuyValueSol = pendingOrders.filter((o) => o.side === 'buy').reduce((a, o) => a + (o.valueSol ?? 0), 0);
    const pendingOrderCount = pendingOrders.length;
    const pendingBuyCount = pendingOrders.filter((o) => o.side === 'buy').length;
    for (const o of pendingOrders) if (o.side === 'buy') bump(o.walletId);
    const n = p.wallets.length;
    const wheel = this.wheel;
    this.wheel = (this.wheel + 1) % n;
    const turn = (id: number) => (((id - wheel) % n) + n) % n;
    const free = p.wallets
      .filter((w) => max === 0 || (usage.get(w.id) ?? 0) < max)
      .sort((a, b) => (usage.get(a.id) ?? 0) - (usage.get(b.id) ?? 0) || turn(a.id) - turn(b.id));
    if (free.length === 0) {
      return { ok: false, reason: `wszystkie portfele (${p.wallets.length}) mają już ${max} otw. poz. — limit na portfel` };
    }
    let first: RiskResult | null = null;
    for (const w of free) {
      const r = this.checkBuy({ ...p, walletId: w.id, balanceSol: w.balanceSol, pendingBuyValueSol, pendingOrderCount, pendingBuyCount });
      if (r.ok) return r;
      first ??= r;
    }
    return first!;
  }

  checkBuy(p: BuyParams & { walletId: number; balanceSol: number | null; pendingBuyValueSol?: number; pendingOrderCount?: number; pendingBuyCount?: number }): RiskResult {
    const { trading: t, risk: r } = this.settings.get();
    const allowedStatus = p.manual ? ['running', 'paused'] : ['running'];
    if (!allowedStatus.includes(p.session.status)) return { ok: false, reason: `sesja w stanie ${p.session.status}` };
    if (!(p.solUsd > 0)) return { ok: false, reason: 'brak kursu waluty natywnej w USD' };
    if (p.usd < t.minTradeUsd) return { ok: false, reason: `kwota poniżej minimum ${t.minTradeUsd} USD` };
    if (p.usd > t.maxTradeUsd) return { ok: false, reason: `kwota powyżej maksimum ${t.maxTradeUsd} USD` };
    if (p.openPositions.length + (p.pendingBuyCount ?? 0) >= t.maxOpenPositions) return { ok: false, reason: 'limit otwartych pozycji' };

    const breach = this.checkLimits(p.stats);
    if (breach) return { ok: false, reason: breach };

    if (this.repo.countTrades(p.session.id) + (p.pendingOrderCount ?? 0) >= r.maxTradesPerSession) return { ok: false, reason: 'limit transakcji w sesji' };
    if (this.repo.countTrades(p.session.id, Date.now() - 3600_000) + (p.pendingOrderCount ?? 0) >= r.maxTradesPerHour) {
      return { ok: false, reason: 'limit transakcji na godzinę' };
    }

    const deployedUsd = (p.openPositions.reduce((a, x) => a + x.costSol, 0) + (p.pendingBuyValueSol ?? 0)) * p.solUsd;
    if (deployedUsd + p.usd > r.maxDeployedUsd + 1e-9) {
      return { ok: false, reason: `limit kapitału w pozycjach (${r.maxDeployedUsd} USD)` };
    }
    const equityUsd = p.stats.currentCapital.usd;
    if (equityUsd > 0 && ((deployedUsd + p.usd) / equityUsd) * 100 > r.maxDeployedPctOfEquity + 1e-9) {
      return { ok: false, reason: `limit ${r.maxDeployedPctOfEquity}% kapitału w pozycjach` };
    }

    const valueSol = p.usd / p.solUsd;
    if (p.balanceSol === null) return { ok: false, reason: 'nieznane saldo portfela' };
    const chain = p.session.chain;
    const sym = p.session.nativeSymbol;
    const required = valueSol + this.chains.networkFeeEstimate(chain) + this.chains.firstBuyRent(p.session, !this.repo.walletHasPosition(p.session.id, p.walletId)) + this.chains.gasReserve(chain);
    if (required > p.balanceSol + 1e-12) {
      return {
        ok: false,
        reason: `niewystarczające saldo portfela${p.walletId ? ` #${p.walletId}` : ''}: potrzeba ${required.toFixed(6)} ${sym} (z opłatami i rezerwą), dostępne ${p.balanceSol.toFixed(6)} ${sym}`,
      };
    }
    return { ok: true, valueSol, walletId: p.walletId };
  }
}
