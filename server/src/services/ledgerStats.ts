import type { AdvancedStats, AdvancedRange, LedgerTotals, SessionLedger, SessionRecord } from '../../../shared/types.ts';
import type { Repository } from '../db/repository.ts';

/**
 * Rozliczenie z KSIĘGI (transakcje bota, wolumen i publikacje calloutów) — bez sald portfeli.
 *
 * Saldo portfeli zmienia się też od przelewów między kontami, zasileń, mostów i wymian na USDC; liczenie wyniku jako
 * „saldo na koniec − saldo na start” wrzucało to wszystko w zysk/stratę sesji (sesja 92: −$64,99 zamiast −$36,61).
 * Tu wynik składa się wyłącznie z tego, co bot faktycznie zrobił:
 *
 *   handel   = sprzedaże + wartość otwartych pozycji − zakupy   (kwoty USD z chwili każdej transakcji)
 *   wynik    = handel − gas sieci − rent kont tokenów + saldo calloutów (zwrot ze sprzedaży − zakup przez platformę)
 *
 * Przelewy / zasilenia kont nie wchodzą ani do wolumenu, ani do wyniku (to przesunięcie środków, nie zysk ani strata).
 */

type Row = Record<string, unknown>;

/**
 * Transakcje z podziałem kwoty sprzedaży: sprzedaż pozycji sprzedaje CAŁE saldo tokena z portfela — także tokeny kupione
 * przez stronę platformy pod callout (FOMO za USDC) i resztki. `own_usd` = część odpowiadająca ilości tokenów pozycji
 * (z jej zakupu), reszta (`value_usd − own_usd`) to tokeny spoza pozycji. Bez tego podziału np. pozycja za $0,19
 * „sprzedawała się” za $12,39 i zwrot z calloutu wyglądał jak zysk z handlu (10.12: 104 sprzedaże, $339).
 */
/**
 * Od tej chwili zakupy pod callouty (przez platformę) są zapisywane w `callout_volume`. Tokeny spoza pozycji sprzedane
 * WCZEŚNIEJ nie mają zapisanego zakupu — liczą się do wolumenu, ale nie do wyniku (inaczej sam zwrot bez kosztu zakupu
 * podnosił wynik: 10.12, sesje 89–90 +$122).
 */
export const CALLOUT_TRACKING_START = 1796943600000; // 2026-12-11 00:00 CET

const TX = `(SELECT t.session_id, t.position_id, t.side, t.ts, t.mode, t.network_fee_sol, t.fee_sol, t.sol_usd, t.value_sol, t.value_usd,
    CASE WHEN t.side = 'sell' AND b.amount > 0 AND t.amount > b.amount THEN t.value_usd * b.amount / t.amount ELSE t.value_usd END AS own_usd
  FROM trades t LEFT JOIN trades b ON b.position_id = t.position_id AND b.side = 'buy')`;
const n = (v: unknown) => (typeof v === 'number' ? v : Number(v ?? 0)) || 0;

export interface LedgerOpts {
  /** bieżąca cena tokena sesji (w walucie natywnej) — do wyceny otwartych pozycji */
  priceSol?: number | null;
  /** bieżący kurs waluty natywnej sieci sesji (USD) */
  nativeUsd: number;
}

export class LedgerStats {
  private repo: Repository;
  constructor(repo: Repository) {
    this.repo = repo;
  }

  private all(sql: string, ...p: (string | number | null)[]): Row[] {
    return this.repo.db.all<Row>(sql, ...p);
  }
  private one(sql: string, ...p: (string | number | null)[]): Row {
    return this.repo.db.get<Row>(sql, ...p) ?? {};
  }

  /** Rozliczenie jednej sesji. */
  session(s: SessionRecord, o: LedgerOpts): SessionLedger {
    const t = this.one(
      `SELECT
         COUNT(*) AS trades,
         COALESCE(SUM(CASE WHEN side = 'buy' THEN own_usd END), 0) AS buys,
         COALESCE(SUM(CASE WHEN side = 'sell' THEN own_usd END), 0) AS sells,
         COALESCE(SUM(value_usd - own_usd), 0) AS extra,
         COALESCE(SUM(CASE WHEN ts >= ${CALLOUT_TRACKING_START} THEN value_usd - own_usd END), 0) AS extraTracked,
         COALESCE(SUM(CASE WHEN side = 'buy' THEN 1 END), 0) AS nb,
         COALESCE(SUM(CASE WHEN side = 'sell' THEN 1 END), 0) AS ns,
         COALESCE(SUM(network_fee_sol * sol_usd), 0) AS gas,
         COALESCE(SUM(fee_sol * sol_usd), 0) AS fee,
         COALESCE(SUM(value_sol), 0) AS vsol,
         COALESCE(AVG(sol_usd), 0) AS px
       FROM ${TX} WHERE session_id = ?`,
      s.id,
    );
    const p = this.one(
      `SELECT COUNT(*) AS opened,
         COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 END), 0) AS closed,
         COALESCE(SUM(CASE WHEN status = 'open' THEN 1 END), 0) AS open,
         COALESCE(SUM(CASE WHEN status = 'open' THEN amount END), 0) AS openAmount,
         COALESCE(SUM(CASE WHEN status = 'closed' AND realized_pnl_sol >= 0 THEN 1 END), 0) AS wins
       FROM positions WHERE session_id = ?`,
      s.id,
    );
    const cv = this.one(
      `SELECT COALESCE(SUM(CASE WHEN side = 'buy' THEN usd END), 0) AS b, COALESCE(SUM(CASE WHEN side = 'sell' THEN usd END), 0) AS s
       FROM callout_volume WHERE session_id = ?`,
      s.id,
    );
    const ce = this.all(`SELECT platform, COUNT(*) AS c FROM callout_events WHERE session_id = ? AND status = 'ready' GROUP BY platform`, s.id);
    const calloutsByPlatform: Record<string, number> = {};
    for (const r of ce) calloutsByPlatform[String(r.platform)] = n(r.c);

    const price = o.priceSol ?? 0;
    const openValueUsd = n(p.openAmount) * price * o.nativeUsd;
    const buys = n(t.buys);
    const sells = n(t.sells);
    const gas = n(t.gas);
    // rent kont tokenów (Solana) — zapisany w walucie natywnej; po średnim kursie z transakcji sesji
    const rentUsd = s.rentPaidSol * (n(t.px) || o.nativeUsd);
    const calloutBuy = n(cv.b);
    // tokeny sprzedane razem z pozycją, ale spoza niej (kupione przez platformę pod callout, resztki) — zwrot calloutów
    const extra = n(t.extra);
    const calloutSell = n(cv.s) + n(t.extraTracked);
    const tradingUsd = sells + openValueUsd - buys;
    const calloutNetUsd = calloutSell - calloutBuy;
    const resultUsd = tradingUsd - gas - rentUsd + calloutNetUsd;
    const nativeUsd = o.nativeUsd || n(t.px);
    return {
      chain: s.chain,
      nativeSymbol: s.nativeSymbol,
      volumeUsd: buys + sells + calloutBuy + n(cv.s) + extra,
      botVolumeUsd: buys + sells,
      calloutVolumeUsd: calloutBuy + n(cv.s) + extra,
      buysUsd: buys,
      sellsUsd: sells,
      trades: n(t.trades),
      buys: n(t.nb),
      sells: n(t.ns),
      positionsOpened: n(p.opened),
      positionsClosed: n(p.closed),
      positionsOpen: n(p.open),
      wins: n(p.wins),
      calloutsPosted: Object.values(calloutsByPlatform).reduce((a, b) => a + b, 0),
      calloutsByPlatform,
      openValueUsd,
      tradingUsd,
      gasUsd: gas,
      rentUsd,
      platformFeesUsd: n(t.fee),
      calloutBuyUsd: calloutBuy,
      calloutSellUsd: calloutSell,
      extraTokensUsd: extra,
      calloutNetUsd,
      costsUsd: gas + rentUsd + Math.max(0, -calloutNetUsd),
      resultUsd,
      resultNative: nativeUsd > 0 ? resultUsd / nativeUsd : 0,
      durationSec: Math.max(0, Math.round(((s.endedAt ?? Date.now()) - s.startedAt) / 1000)),
    };
  }

  /** Statystyki zaawansowane za okres: sumy, podział na sieci i platformy, historia w przedziałach, sesje. */
  advanced(range: AdvancedRange, sessionLedger: (s: SessionRecord) => SessionLedger): AdvancedStats {
    const H = 3_600_000;
    const RANGES: Record<AdvancedRange, number> = { '1h': H, '3h': 3 * H, '12h': 12 * H, '24h': 24 * H, '7d': 168 * H, '30d': 720 * H, all: 0 };
    const now = Date.now();
    const since = RANGES[range] ? now - RANGES[range] : 0;
    // przedział historii: 5 min / 15 min / godzina / dzień
    const bucketMs = range === '1h' ? 5 * 60_000 : range === '3h' ? 15 * 60_000 : range === '12h' || range === '24h' ? H : 24 * H;
    // „całość”: od pierwszej transakcji live
    const first = n(this.one(`SELECT MIN(ts) AS t FROM trades WHERE mode = 'live'`).t) || now;
    const from = since || first;

    const empty = (): LedgerTotals => ({ volumeUsd: 0, botVolumeUsd: 0, calloutVolumeUsd: 0, trades: 0, positionsOpened: 0, calloutsPosted: 0, tradingUsd: 0, gasUsd: 0, calloutNetUsd: 0, resultUsd: 0 });
    const add = (a: LedgerTotals, b: Partial<LedgerTotals>) => {
      for (const k of Object.keys(b) as (keyof LedgerTotals)[]) a[k] += b[k] ?? 0;
    };
    const finish = (a: LedgerTotals) => {
      a.volumeUsd = a.botVolumeUsd + a.calloutVolumeUsd;
      a.resultUsd = a.tradingUsd - a.gasUsd + a.calloutNetUsd;
      return a;
    };

    const totals = empty();
    const byChain = new Map<string, LedgerTotals>();
    const byPlatform = new Map<string, { platform: string; posted: number; failed: number; volumeUsd: number; netUsd: number }>();
    const series = new Map<number, LedgerTotals>();
    const chainOf = (c: string) => byChain.get(c) ?? (byChain.set(c, empty()), byChain.get(c)!);
    const platOf = (p: string) => byPlatform.get(p) ?? (byPlatform.set(p, { platform: p, posted: 0, failed: 0, volumeUsd: 0, netUsd: 0 }), byPlatform.get(p)!);
    const bucketOf = (b: number) => series.get(b) ?? (series.set(b, empty()), series.get(b)!);
    const put = (chain: string, bucket: number, v: Partial<LedgerTotals>) => {
      add(totals, v);
      add(chainOf(chain), v);
      add(bucketOf(bucket), v);
    };

    // wolumen i gas transakcji bota (live) — w chwili transakcji
    for (const r of this.all(
      `SELECT s.chain AS chain, (t.ts / ?) AS b, COUNT(*) AS c, SUM(t.own_usd) AS v, SUM(t.value_usd - t.own_usd) AS extra,
         SUM(CASE WHEN t.ts >= ${CALLOUT_TRACKING_START} THEN t.value_usd - t.own_usd ELSE 0 END) AS extraT,
         SUM(t.network_fee_sol * t.sol_usd) AS gas
       FROM ${TX} t JOIN sessions s ON s.id = t.session_id
       WHERE t.ts >= ? AND t.mode = 'live' GROUP BY s.chain, b`,
      bucketMs,
      from,
    )) {
      // tokeny spoza pozycji sprzedane razem z nią — wolumen i zwrot calloutów (nie handel bota)
      put(String(r.chain), Math.floor(n(r.b)) * bucketMs, { botVolumeUsd: n(r.v), trades: n(r.c), gasUsd: n(r.gas), calloutVolumeUsd: n(r.extra), calloutNetUsd: n(r.extraT) });
    }
    // handel (przed gasem): pozycje zamknięte w okresie — sprzedaż − zakup, po kwotach USD z chwili transakcji
    for (const r of this.all(
      `SELECT s.chain AS chain, (p.closed_at / ?) AS b, SUM(CASE WHEN t.side = 'sell' THEN t.own_usd ELSE -t.own_usd END) AS tr
       FROM positions p JOIN sessions s ON s.id = p.session_id JOIN ${TX} t ON t.position_id = p.id
       WHERE p.status = 'closed' AND p.closed_at >= ? AND s.mode = 'live' GROUP BY s.chain, b`,
      bucketMs,
      from,
    )) {
      put(String(r.chain), Math.floor(n(r.b)) * bucketMs, { tradingUsd: n(r.tr) });
    }
    // pozycje otwarte w okresie
    for (const r of this.all(
      `SELECT s.chain AS chain, (p.opened_at / ?) AS b, COUNT(*) AS c FROM positions p JOIN sessions s ON s.id = p.session_id
       WHERE p.opened_at >= ? AND s.mode = 'live' GROUP BY s.chain, b`,
      bucketMs,
      from,
    )) {
      put(String(r.chain), Math.floor(n(r.b)) * bucketMs, { positionsOpened: n(r.c) });
    }
    // wolumen calloutów poza księgą sesji (zakup przez platformę, sprzedaż po calloucie)
    for (const r of this.all(
      `SELECT chain, platform, (ts / ?) AS b, SUM(usd) AS v, SUM(CASE WHEN side = 'sell' THEN usd ELSE -usd END) AS net
       FROM callout_volume WHERE ts >= ? GROUP BY chain, platform, b`,
      bucketMs,
      from,
    )) {
      put(String(r.chain), Math.floor(n(r.b)) * bucketMs, { calloutVolumeUsd: n(r.v), calloutNetUsd: n(r.net) });
      const pl = platOf(String(r.platform));
      pl.volumeUsd += n(r.v);
      pl.netUsd += n(r.net);
    }
    // publikacje calloutów
    for (const r of this.all(
      `SELECT chain, platform, (ts / ?) AS b, SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS ok, SUM(CASE WHEN status = 'ready' THEN 0 ELSE 1 END) AS bad
       FROM callout_events WHERE ts >= ? GROUP BY chain, platform, b`,
      bucketMs,
      from,
    )) {
      put(String(r.chain), Math.floor(n(r.b)) * bucketMs, { calloutsPosted: n(r.ok) });
      const pl = platOf(String(r.platform));
      pl.posted += n(r.ok);
      pl.failed += n(r.bad);
    }

    // pełna oś czasu (także puste przedziały)
    const start = Math.floor(from / bucketMs) * bucketMs;
    const buckets: { ts: number; totals: LedgerTotals }[] = [];
    for (let b = start; b <= now; b += bucketMs) buckets.push({ ts: b, totals: finish(series.get(b) ?? empty()) });
    // „całość” na dziennych przedziałach może mieć setki punktów — wystarczy ostatnie 120
    const seriesOut = buckets.slice(-120);

    const sessions = this.repo
      .listSessions(500)
      .filter((s) => s.mode === 'live' && (s.endedAt ?? now) >= from)
      .map((s) => ({ id: s.id, tokenSymbol: s.tokenSymbol, chain: s.chain, startedAt: s.startedAt, endedAt: s.endedAt, status: s.status, ledger: sessionLedger(s) }));

    return {
      range,
      from,
      to: now,
      bucketMs,
      totals: finish(totals),
      byChain: [...byChain.entries()].map(([chain, t]) => ({ chain, ...finish(t) })).sort((a, b) => b.volumeUsd - a.volumeUsd),
      byPlatform: [...byPlatform.values()].sort((a, b) => b.posted - a.posted),
      series: seriesOut,
      sessions,
    };
  }
}
