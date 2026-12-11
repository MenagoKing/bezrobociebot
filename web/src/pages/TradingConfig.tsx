import type { TradingConfig as TC } from '../../../shared/types.ts';
import { SettingsForm, type FieldGroup } from '../components/settings.tsx';
import { fmtPct, fmtSol, fmtUsd } from '../format.ts';
import { useStore } from '../store.ts';

const TRADING_GROUPS: FieldGroup[] = [
  {
    title: 'Kwoty',
    desc: 'Ile bot wydaje na jedną transakcję.',
    fields: [
      { key: 'minTradeUsd', label: 'Minimalna kwota', type: 'number', unit: 'USD', step: 0.05, def: 0.2 },
      { key: 'maxTradeUsd', label: 'Maksymalna kwota', type: 'number', unit: 'USD', step: 0.05, def: 1.5 },
      { key: 'tradeSizing', label: 'Wielkość transakcji', type: 'select', options: [['random', 'Losowa z zakresu min–max'], ['fixed', 'Stała']], def: 'random' },
      { key: 'fixedTradeUsd', label: 'Stała kwota', type: 'number', unit: 'USD', step: 0.05, def: 0.5, help: 'Używana przy wielkości „Stała”' },
    ],
  },
  {
    title: 'Pozycje',
    desc: 'Ile pozycji naraz i na jakich tokenach wolno je otwierać.',
    fields: [
      { key: 'maxOpenPositions', label: 'Maks. liczba otwartych pozycji', type: 'number', step: 1, min: 1, def: 1 },
      {
        key: 'maxPositionsPerWallet',
        label: 'Maks. pozycji na jeden portfel',
        type: 'number',
        step: 1,
        min: 0,
        def: 0,
        help: '0 = bez limitu. 1 = każda pozycja z osobnego portfela (dodaj portfele w Konto i portfel → Portfele handlowe).',
      },
      { key: 'minLiquidityUsd', label: 'Min. płynność tokena', type: 'number', unit: 'USD', step: 100, def: 3000 },
    ],
  },
  {
    title: 'Wejście',
    desc: 'Warunki kupna w trybie scenariuszy. Taktyka Kontra ma własne reguły w zakładce Strategia.',
    fields: [
      { key: 'entryScenarios', label: 'Kupuj tylko przy scenariuszach', type: 'scenarios', def: ['MODERATE_GROWTH', 'BASE_BUILDING'], help: 'Pusta lista = strategia nie kupuje (tylko polecenia ręczne)' },
      { key: 'minConfidence', label: 'Min. pewność klasyfikacji', type: 'number', step: 0.05, min: 0, max: 1, def: 0.3, help: '0–1' },
      { key: 'minVolumeRatio', label: 'Min. wzrost wolumenu', type: 'number', unit: '×', step: 0.1, min: 0, def: 0, help: '0 = wyłączone; 1.5 = wolumen o 50% wyższy niż wcześniej' },
      { key: 'minBuySellRatio', label: 'Min. przewaga kupujących (5 min)', type: 'number', unit: '×', step: 0.1, min: 0, def: 0, help: '0 = wyłączone; 1.3 = o 30% więcej kupna niż sprzedaży' },
    ],
  },
  {
    title: 'Wyjście',
    desc: 'Kiedy bot zamyka pozycję.',
    fields: [
      { key: 'takeProfitPct', label: 'Take profit', type: 'number', unit: '%', step: 0.5, def: 15, help: '0 = wyłączone' },
      { key: 'stopLossPct', label: 'Stop loss', type: 'number', unit: '%', step: 0.5, def: 10, help: 'Po min. czasie trzymania' },
      { key: 'trailingStopPct', label: 'Trailing stop', type: 'number', unit: '%', step: 0.5, def: 8, help: 'Od szczytu, gdy pozycja była na plusie' },
      { key: 'hardStopLossPct', label: 'Twardy stop loss', type: 'number', unit: '%', step: 0.5, def: 25, help: 'Działa zawsze, także przed min. czasem' },
      { key: 'exitOnScenarios', label: 'Wyjście przy scenariuszach', type: 'scenarios', def: ['DOWNTREND'] },
    ],
  },
  {
    title: 'Czas',
    desc: 'Jak długo trzymać pozycję i jak często działać.',
    fields: [
      { key: 'minHoldSeconds', label: 'Min. czas utrzymywania pozycji', type: 'number', unit: 's', step: 1, def: 60 },
      { key: 'maxHoldSeconds', label: 'Maks. czas utrzymywania', type: 'number', unit: 's', step: 1, def: 900, help: '0 = bez limitu' },
      { key: 'buyCooldownSeconds', label: 'Odstęp między zakupami (min.)', type: 'number', unit: 's', step: 1, def: 90 },
      { key: 'buyCooldownMaxSeconds', label: 'Odstęp między zakupami (maks.)', type: 'number', unit: 's', step: 1, def: 90, help: '≤ minimum = odstęp stały; wyżej = bot losuje odstęp z tego zakresu po każdym zakupie' },
      { key: 'evaluationIntervalSeconds', label: 'Częstotliwość decyzji', type: 'number', unit: 's', step: 1, def: 3 },
    ],
  },
  {
    title: 'Wykonanie (live)',
    desc: 'Parametry prawdziwych zleceń — wszystkie sieci.',
    fields: [
      { key: 'slippageBps', label: 'Maks. poślizg', type: 'number', unit: 'bps', step: 10, def: 300, help: '100 bps = 1%' },
      { key: 'priorityFeeLamports', label: 'Opłata priorytetowa (Solana)', type: 'number', unit: 'lamport', step: 10000, def: 100_000, help: '1 SOL = 1 000 000 000 lamportów. Gaz w sieciach EVM ustala RPC.' },
    ],
  },
  {
    title: 'Symulacja (paper)',
    desc: 'Koszty i kapitał używane w trybie symulacji.',
    fields: [
      { key: 'paperStartingCapitalUsd', label: 'Domyślny kapitał początkowy', type: 'number', unit: 'USD', step: 0.1, def: 1.5 },
      { key: 'paperPlatformFeePct', label: 'Prowizja platformy', type: 'number', unit: '%', step: 0.05, def: 1 },
      { key: 'paperNetworkFeeSol', label: 'Opłata bazowa sieci (Solana)', type: 'number', unit: 'SOL', step: 0.000001, def: 0.000005, help: 'Dla sieci EVM: Ustawienia → Sieci i połączenia' },
      { key: 'paperSlippagePct', label: 'Poślizg symulowany', type: 'number', unit: '%', step: 0.1, def: 0.5 },
      { key: 'paperAtaRentSol', label: 'Rent konta tokena (Solana)', type: 'number', unit: 'SOL', step: 0.0001, def: 0.00203928, help: 'Jednorazowo przy pierwszym zakupie; sieci EVM nie mają rentu' },
    ],
  },
];

const RISK_GROUPS: FieldGroup[] = [
  {
    title: 'Limity kapitału',
    fields: [
      { key: 'maxDeployedUsd', label: 'Maks. kapitał w pozycjach', type: 'number', unit: 'USD', step: 0.1, def: 1.5 },
      { key: 'maxDeployedPctOfEquity', label: 'Maks. udział kapitału w pozycjach', type: 'number', unit: '%', step: 5, def: 100 },
      { key: 'solReserve', label: 'Rezerwa SOL na opłaty (Solana)', type: 'number', unit: 'SOL', step: 0.0005, def: 0.002, help: 'Rezerwa dla sieci EVM: Ustawienia → Sieci i połączenia' },
    ],
  },
  {
    title: 'Limity strat i kosztów',
    fields: [
      { key: 'maxSessionLossUsd', label: 'Maks. strata sesji', type: 'number', unit: 'USD', step: 0.1, def: 0.5, help: '0 = wyłączone' },
      { key: 'maxSessionLossPct', label: 'Maks. strata sesji', type: 'number', unit: '%', step: 1, def: 40, help: '0 = wyłączone' },
      { key: 'tokenDropPausePct', label: 'Bezpiecznik: wstrzymaj przy spadku ceny tokena o', type: 'number', unit: '%', step: 1, def: 30, help: 'od szczytu z okna poniżej; 0 = wyłączone. Wznowienie: przycisk „Wznów” — strata i szczyt liczą się wtedy od nowa' },
      { key: 'tokenDropWindowMin', label: 'Bezpiecznik: okno szczytu ceny', type: 'number', unit: 'min', step: 5, def: 60 },
      { key: 'maxCostsUsd', label: 'Maks. koszty (prowizje + opłaty + rent)', type: 'number', unit: 'USD', step: 0.1, def: 0.6, help: '0 = wyłączone' },
      { key: 'onLimitBreach', label: 'Po przekroczeniu limitu', type: 'select', options: [['pause', 'Wstrzymaj sesję'], ['stop_and_liquidate', 'Zatrzymaj i sprzedaj wszystko']], def: 'pause' },
    ],
  },
  {
    title: 'Limity aktywności',
    fields: [
      { key: 'maxTradesPerSession', label: 'Maks. transakcji w sesji', type: 'number', step: 1, def: 60 },
      { key: 'maxTradesPerHour', label: 'Maks. transakcji na godzinę', type: 'number', step: 1, def: 20 },
    ],
  },
  {
    title: 'Awarie i bezpieczeństwo',
    fields: [
      { key: 'emergencyLiquidate', label: 'Emergency Stop sprzedaje pozycje', type: 'toggle', def: true },
      { key: 'pauseKeepsHardStop', label: 'Twardy stop loss działa w pauzie', type: 'toggle', def: true },
      { key: 'maxOrderRetries', label: 'Liczba prób zlecenia', type: 'number', step: 1, def: 3 },
      { key: 'errorRecoverySeconds', label: 'Automatyczne wznowienie po błędzie', type: 'number', unit: 's', step: 5, def: 30 },
      { key: 'maxDataAgeSeconds', label: 'Maks. wiek danych rynkowych', type: 'number', unit: 's', step: 5, def: 30, help: 'Starsze dane blokują decyzje' },
    ],
  },
];

/** Szacunek kosztu pełnego cyklu (kupno + sprzedaż) dla danej kwoty — pomaga ocenić sens małych transakcji. */
function CostEstimator({ cfg }: { cfg: TC }) {
  const solUsd = useStore((s) => s.market.snapshot?.solUsd ?? (s.wallet.solUsd || s.settings.system.simulatedSolUsd));
  const sizes = [cfg.minTradeUsd, (cfg.minTradeUsd + cfg.maxTradeUsd) / 2, cfg.maxTradeUsd];
  const net = cfg.paperNetworkFeeSol + cfg.priorityFeeLamports / 1e9;
  return (
    <div className="panel" style={{ background: 'var(--bg-2)' }}>
      <div className="panel-head"><div className="panel-title">Koszt pełnego cyklu na Solanie (szacunek)</div></div>
      <div className="panel-body col small">
        {sizes.map((usd) => {
          const fees = (usd * cfg.paperPlatformFeePct * 2) / 100 + usd * (cfg.paperSlippagePct * 2) / 100 + net * 2 * solUsd;
          const withRent = fees + cfg.paperAtaRentSol * solUsd;
          return (
            <div key={usd} className="spread">
              <span className="mono">{fmtUsd(usd)}</span>
              <span className="mono">
                {fmtUsd(fees)} <span className="muted">({fmtPct((fees / usd) * 100, false, 1)})</span>
                <span className="faint"> · z rentem {fmtPct((withRent / usd) * 100, false, 0)}</span>
              </span>
            </div>
          );
        })}
        <div className="faint">
          Prowizja {cfg.paperPlatformFeePct}% ×2, poślizg {cfg.paperSlippagePct}% ×2, opłaty sieci {fmtSol(net * 2)}, rent {fmtSol(cfg.paperAtaRentSol)} (jednorazowo). Pozycja musi zyskać co najmniej tyle, by wyjść na zero.
        </div>
      </div>
    </div>
  );
}

/** Ustawienia → Strategia: kwoty, czasy, wejście/wyjście, wykonanie, symulacja. */
export function StrategySettings() {
  return (
    <SettingsForm section="trading" title="Handel i wykonanie" groups={TRADING_GROUPS} tabbed aside={(draft) => <CostEstimator cfg={draft} />} />
  );
}

/** Ustawienia → Ryzyko: limity kapitału, strat, aktywności i zachowanie przy awariach. */
export function RiskSettings() {
  return <SettingsForm section="risk" title="Limity ryzyka" groups={RISK_GROUPS} tabbed />;
}

// ---------- portfele premium: własne kwoty i limity (reszta ustawień wspólna ze zwykłymi) ----------

const PREMIUM_TRADING_GROUPS: FieldGroup[] = [
  {
    title: 'Kwoty',
    desc: 'Ile bot wydaje na jedną transakcję z portfela premium.',
    fields: [
      { key: 'minTradeUsd', label: 'Minimalna kwota', type: 'number', unit: 'USD', step: 1, def: 25 },
      { key: 'maxTradeUsd', label: 'Maksymalna kwota', type: 'number', unit: 'USD', step: 1, def: 60 },
      { key: 'tradeSizing', label: 'Wielkość transakcji', type: 'select', options: [['random', 'Losowa z zakresu min–max'], ['fixed', 'Stała']], def: 'random' },
      { key: 'fixedTradeUsd', label: 'Stała kwota', type: 'number', unit: 'USD', step: 1, def: 30, help: 'Używana przy wielkości „Stała”' },
    ],
  },
  {
    title: 'Pozycje',
    desc: 'Limity liczone osobno dla portfeli premium — nie zabierają miejsca zwykłym.',
    fields: [
      { key: 'maxOpenPositions', label: 'Maks. otwartych pozycji (premium łącznie)', type: 'number', step: 1, min: 1, def: 10 },
      { key: 'maxPositionsPerWallet', label: 'Maks. pozycji na jeden portfel', type: 'number', step: 1, min: 0, def: 1, help: '0 = bez limitu' },
    ],
  },
];

const PREMIUM_RISK_GROUPS: FieldGroup[] = [
  {
    title: 'Limity kapitału',
    desc: 'Kapitał w pozycjach portfeli premium. Limity strat, kosztów i liczby transakcji sesji są wspólne (zakładka Zwykłe).',
    fields: [{ key: 'maxDeployedUsd', label: 'Maks. kapitał w pozycjach premium', type: 'number', unit: 'USD', step: 10, def: 500 }],
  },
];

const SHARED_NOTE = 'Wejście, wyjście, czas trzymania, wykonanie i symulacja są wspólne dla portfeli zwykłych i premium — zmienisz je w zakładce Zwykłe.';

/** Ustawienia → Handel (Premium): kwoty i limity pozycji portfeli premium. */
export function PremiumStrategySettings() {
  return (
    <>
      <div className="small muted">{SHARED_NOTE}</div>
      <SettingsForm section="premium" title="Handel — portfele premium" groups={PREMIUM_TRADING_GROUPS} />
    </>
  );
}

/** Ustawienia → Ryzyko (Premium): limit kapitału w pozycjach premium. */
export function PremiumRiskSettings() {
  return <SettingsForm section="premium" title="Limity ryzyka — portfele premium" groups={PREMIUM_RISK_GROUPS} />;
}
