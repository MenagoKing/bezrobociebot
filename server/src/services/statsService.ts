import type { ExecutionSummary, Money, Position, SessionRecord, SessionStats, Trade } from '../../../shared/types.ts';
import type { Repository } from '../db/repository.ts';
import type { MarketService } from '../market/marketService.ts';
import { LedgerStats } from './ledgerStats.ts';

/** Statystyki finansowe sesji — zawsze w SOL i USD. */
export class StatsService {
  private repo: Repository;
  private market: MarketService;

  readonly ledger: LedgerStats;

  constructor(repo: Repository, market: MarketService) {
    this.ledger = new LedgerStats(repo);
    this.repo = repo;
    this.market = market;
  }

  compute(session: SessionRecord, opts: { balanceSol?: number | null; priceSol?: number; solUsd?: number } = {}): SessionStats {
    const positions = this.repo.listPositions(session.id);
    const trades = this.repo.listTrades({ sessionId: session.id, limit: 1_000_000 });
    // kurs waluty natywnej SIECI SESJI (wcześniej solUsdNow() = kurs aktywnego tokena: zakończona sesja BNB liczona po kursie SOL)
    const solUsd = opts.solUsd ?? this.market.nativeUsdNow(session.chain);
    const lastTradePrice = trades[0]?.priceSol ?? 0;
    const priceSol =
      opts.priceSol ?? (this.market.token?.address === session.tokenAddress ? this.market.snapshot?.priceSol : undefined) ?? lastTradePrice;
    const m = (sol: number): Money => ({ sol, usd: sol * solUsd });

    const open = positions.filter((p) => p.status === 'open');
    const closed = positions.filter((p) => p.status === 'closed');
    const positionsValueSol = open.reduce((a, p) => a + p.amount * priceSol, 0);
    // live: saldo to suma sald portfeli z RPC; `null` = nieznane (błąd RPC, nieaktualne dane). Wtedy liczymy
    // „jak gdyby” od kapitału startowego, ale oznaczamy wynik jako niepewny — limity ryzyka nie mogą na nim polegać.
    const balanceKnown = session.mode === 'paper' || typeof opts.balanceSol === 'number';
    const realizedSol = closed.reduce((a, p) => a + (p.realizedPnlSol ?? 0), 0);
    // saldo nieznane (live): szacunek z księgi — kapitał startowy + zrealizowany wynik − koszt otwartych pozycji.
    // Wcześniej brany był sam kapitał startowy, a do niego wartość otwartych pozycji, czyli te same środki dwa razy
    // (sesja 86: +0,257 BNB „szacunku” przy −0,065 BNB zrealizowanej straty)
    const ledgerBalanceSol = session.startCapitalSol + realizedSol - open.reduce((a, p) => a + p.costSol, 0);
    const balanceSol = opts.balanceSol ?? (session.mode === 'paper' ? session.paperBalanceSol : ledgerBalanceSol);
    const currentSol = balanceSol + positionsValueSol;
    const realizedUsd = closed.reduce((a, p) => a + (p.realizedPnlUsd ?? 0), 0);
    const unrealizedSol = open.reduce((a, p) => a + (p.amount * priceSol - p.costSol), 0);
    const platformFeesSol = trades.reduce((a, t) => a + t.feeSol, 0);
    const networkFeesSol = trades.reduce((a, t) => a + t.networkFeeSol, 0);
    // wolumen calloutów poza księgą sesji (zakup strony platformy, sprzedaż po calloucie) — w USD, przeliczony po kursie
    const cv = this.repo.calloutVolumeForSession(session.id);
    const cvBuySol = solUsd > 0 ? cv.buyUsd / solUsd : 0;
    const cvSellSol = solUsd > 0 ? cv.sellUsd / solUsd : 0;
    const tradesVolumeSol = trades.reduce((a, t) => a + t.valueSol, 0);
    const volumeSol = tradesVolumeSol + cvBuySol + cvSellSol;
    const buyVolumeSol = trades.reduce((a, t) => a + (t.side === 'buy' ? t.valueSol : 0), 0) + cvBuySol;
    const end = session.endedAt ?? Date.now();
    // wynik sesji z KSIĘGI (handel − gas − rent + callouty), nie z różnicy sald: przelewy, zasilenia kont i mosty nie są
    // zyskiem ani stratą sesji. Z tego wyniku korzystają też limity straty sesji
    const ledger = this.ledger.session(session, { priceSol, nativeUsd: solUsd });
    const totalPnlSol = solUsd > 0 ? ledger.resultUsd / solUsd : 0;

    return {
      sessionId: session.id,
      startCapital: { sol: session.startCapitalSol, usd: session.startCapitalUsd },
      currentCapital: m(currentSol),
      balance: m(balanceSol),
      positionsValue: m(positionsValueSol),
      realizedPnl: { sol: realizedSol, usd: realizedUsd },
      unrealizedPnl: m(unrealizedSol),
      totalPnl: { sol: totalPnlSol, usd: ledger.resultUsd },
      pnlPct: session.startCapitalUsd > 0 ? (ledger.resultUsd / session.startCapitalUsd) * 100 : 0,
      platformFees: m(platformFeesSol),
      networkFees: m(networkFeesSol),
      rent: m(session.rentPaidSol),
      totalCosts: m(platformFeesSol + networkFeesSol + session.rentPaidSol),
      buys: trades.filter((t) => t.side === 'buy').length,
      sells: trades.filter((t) => t.side === 'sell').length,
      wins: closed.filter((p) => (p.realizedPnlSol ?? 0) >= 0).length,
      losses: closed.filter((p) => (p.realizedPnlSol ?? 0) < 0).length,
      // wolumen z księgi (USD z chwili transakcji); w walucie natywnej z sumy transakcji — składniki zawsze się sumują
      totalVolume: { sol: volumeSol, usd: ledger.volumeUsd },
      buyVolume: { sol: buyVolumeSol, usd: ledger.buysUsd + ledger.calloutBuyUsd },
      sellVolume: { sol: volumeSol - buyVolumeSol, usd: ledger.volumeUsd - ledger.buysUsd - ledger.calloutBuyUsd },
      calloutVolume: { sol: solUsd > 0 ? ledger.calloutVolumeUsd / solUsd : 0, usd: ledger.calloutVolumeUsd },
      avgTrade: m(trades.length ? tradesVolumeSol / trades.length : 0),
      openPositions: open.length,
      durationSec: Math.max(0, Math.round((end - session.startedAt) / 1000)),
      solUsd,
      nativeSymbol: session.nativeSymbol,
      balanceKnown,
      execution: executionSummary(closed, trades, solUsd),
      ledger,
    };
  }

  /** Pozycje z bieżącą wyceną (do tabel w panelu). */
  withMarks(positions: Position[], priceSol: number | undefined, solUsd: number): Position[] {
    if (!priceSol) return positions;
    return positions.map((p) => {
      if (p.status !== 'open') return p;
      const value = p.amount * priceSol;
      const pnl = value - p.costSol;
      return {
        ...p,
        markPriceSol: priceSol,
        unrealizedPnlSol: pnl,
        unrealizedPnlUsd: pnl * solUsd,
        unrealizedPnlPct: p.costSol > 0 ? (pnl / p.costSol) * 100 : 0,
      };
    });
  }
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Koszt obrotu: średni wynik pozycji i składniki z pomiaru wycena → wykonanie (transakcje z `exec`). */
export function executionSummary(closed: Position[], trades: Trade[], solUsd: number): ExecutionSummary {
  const m = trades.filter((t) => t.exec);
  // koszt poślizgu: sprzedaż — brakujące lamporty; kupno — część wydanej kwoty odpowiadająca brakującym tokenom
  const slipSol = m.reduce((a, t) => a + (t.side === 'sell' ? (Number(t.exec!.quoteOut) - Number(t.exec!.actualOut)) / 1e9 : (t.valueSol * t.exec!.slipPct) / 100), 0);
  const fees = m.filter((t) => t.exec!.feeSol !== null && t.valueSol > 0);
  return {
    avgRoundTripPct: mean(closed.filter((p) => p.costSol > 0).map((p) => ((p.realizedPnlSol ?? 0) / p.costSol) * 100)),
    measured: m.length,
    avgSlipPct: mean(m.map((t) => t.exec!.slipPct)),
    slipCost: { sol: slipSol, usd: slipSol * solUsd },
    avgFeePct: mean(fees.map((t) => (t.exec!.feeSol! / t.valueSol) * 100)),
    avgImpactPct: mean(m.map((t) => t.exec!.impactPct).filter((x): x is number => x !== null)),
    avgQuoteToFillMs: mean(m.map((t) => t.exec!.quoteToFillMs)),
    slippageBps: m[0]?.exec?.slippageBps ?? null,
  };
}
