import { useEffect, useState, type ReactNode } from 'react';
import type { TacticSet } from '../../../shared/types.ts';
import { DEFAULT_TACTICS } from '../../../shared/tactics.ts';
import { api } from '../api.ts';
import { FieldInput, SettingsForm, type FieldGroup } from '../components/settings.tsx';
import { matchesTactic, useTactics, type Tactic } from '../components/Playzone.tsx';
import { ActionButton, InfoTip, PageHeader, Panel, Tabs } from '../components/ui.tsx';
import { toast, useStore } from '../store.ts';

const GROUPS: FieldGroup[] = [
  {
    title: 'Kiedy kupować',
    fields: [
      { key: 'entryScenarios', label: 'Kupuj przy scenariuszach rynku', type: 'scenarios', help: 'Pusta lista = taktyka nie kupuje' },
      { key: 'minConfidence', label: 'Min. pewność analizy', type: 'number', step: 0.05, min: 0, max: 1, help: '0–1, np. 0.5 = 50%' },
      { key: 'minVolumeRatio', label: 'Min. wzrost wolumenu', type: 'number', unit: '×', step: 0.1, min: 0, help: '0 = wyłączone; 1.5 = wolumen o 50% wyższy niż wcześniej' },
      { key: 'minBuySellRatio', label: 'Min. przewaga kupujących (5 min)', type: 'number', unit: '×', step: 0.1, min: 0, help: '0 = wyłączone; 1.3 = o 30% więcej kupna niż sprzedaży' },
      { key: 'buyCooldownSeconds', label: 'Odstęp między zakupami (min.)', type: 'number', unit: 's', step: 5, min: 0 },
      { key: 'buyCooldownMaxSeconds', label: 'Odstęp między zakupami (maks.)', type: 'number', unit: 's', step: 5, min: 0, help: '≤ minimum = odstęp stały; wyżej = bot losuje odstęp z tego zakresu po każdym zakupie' },
    ],
  },
  {
    title: 'Kiedy sprzedawać',
    fields: [
      { key: 'takeProfitPct', label: 'Take profit', type: 'number', unit: '%', step: 0.5, min: 0, help: '0 = bez sztywnego celu (decyduje trailing stop)' },
      { key: 'stopLossPct', label: 'Stop loss', type: 'number', unit: '%', step: 0.5, min: 0, help: '0 = wyłączony' },
      { key: 'trailingStopPct', label: 'Trailing stop', type: 'number', unit: '%', step: 0.5, min: 0, help: 'Spadek od szczytu, gdy pozycja była na plusie; 0 = wyłączony' },
      { key: 'minHoldSeconds', label: 'Min. czas trzymania', type: 'number', unit: 's', step: 5, min: 0 },
      { key: 'maxHoldSeconds', label: 'Maks. czas trzymania', type: 'number', unit: 's', step: 30, min: 0, help: '0 = bez limitu' },
      { key: 'exitOnScenarios', label: 'Sprzedaj też przy scenariuszach', type: 'scenarios' },
    ],
  },
];

/** Taktyka Kontra: wejścia i wyjścia z przepływu transakcji, TP/SL wylicza bot — bez scenariuszy i stałych progów. */
const FLOW_GROUPS: FieldGroup[] = [
  {
    title: 'Co bot obserwuje',
    fields: [
      { key: 'flowMinTradeUsd', label: 'Licz transakcje od', type: 'number', unit: 'USD', step: 0.5, min: 0, help: 'Mniejsze transakcje są pomijane (liczone są wszystkie, także z Twoich portfeli)' },
      { key: 'flowWindowSeconds', label: 'Okno obserwacji', type: 'number', unit: 's', step: 10, min: 5, help: 'Brane są transakcje z ostatnich N sekund' },
      { key: 'flowTriggerCount', label: 'Reakcja po', type: 'number', unit: 'transakcjach', step: 1, min: 1, help: 'Np. 3 = trzy sprzedaże z rzędu → kupno, trzy kupna z rzędu → sprzedaż' },
      { key: 'flowDominance', label: 'Przewaga strony (min.)', type: 'number', unit: '×', step: 0.1, min: 1, help: 'Druga reguła: w oknie obrót jednej strony tyle razy większy niż drugiej (też daje sygnał)' },
      { key: 'flowDominanceMax', label: 'Przewaga strony (maks.)', type: 'number', unit: '×', step: 0.1, min: 1, help: '≤ minimum = przewaga stała; wyżej = bot losuje próg z tego zakresu przy każdej ocenie' },
    ],
  },
  {
    title: 'Cichy rynek',
    fields: [
      { key: 'flowQuietEnabled', label: 'Tryb cichego rynku', type: 'toggle', help: 'Przy małym ruchu bot sam obniża progi i bierze mniejszy zysk; gdy ruch wraca — normalne progi' },
      { key: 'flowQuietBelowTrades', label: 'Cicho, gdy mniej niż', type: 'number', unit: 'transakcji', step: 1, min: 1, help: 'Transakcji od zwykłego progu kwoty w oknie poniżej' },
      { key: 'flowQuietWindowSeconds', label: 'Okno na cichym rynku', type: 'number', unit: 's', step: 30, min: 5, help: 'W nim bot sprawdza ruch i szuka serii' },
      { key: 'flowQuietMinTradeUsd', label: 'Licz wtedy transakcje od', type: 'number', unit: 'USD', step: 0.1, min: 0 },
      { key: 'flowQuietTriggerCount', label: 'Reakcja wtedy po', type: 'number', unit: 'transakcjach', step: 1, min: 1, help: 'Z rzędu po jednej stronie' },
    ],
  },
  {
    title: 'Pozycje',
    fields: [
      { key: 'buyCooldownSeconds', label: 'Odstęp między zakupami (min.)', type: 'number', unit: 's', step: 5, min: 0 },
      { key: 'buyCooldownMaxSeconds', label: 'Odstęp między zakupami (maks.)', type: 'number', unit: 's', step: 5, min: 0, help: '≤ minimum = odstęp stały; wyżej = bot losuje odstęp z tego zakresu po każdym zakupie' },
      { key: 'minHoldSeconds', label: 'Min. czas trzymania', type: 'number', unit: 's', step: 5, min: 0 },
      { key: 'maxHoldSeconds', label: 'Maks. czas trzymania', type: 'number', unit: 's', step: 30, min: 0, help: '0 = bez limitu' },
    ],
  },
  {
    title: 'Przy bezczynności',
    fields: [
      { key: 'flowIdleEnabled', label: 'Reaguj po bezczynności', type: 'toggle', help: 'Gdy długo nie ma sygnału, bot sam zareaguje na ostatnią znaną transakcję na rynku' },
      { key: 'flowIdleSeconds', label: 'Bezczynność dłuższa niż', type: 'number', unit: 's', step: 10, min: 5, help: 'Po tylu sekundach bez sygnału' },
    ],
  },
  {
    title: 'Cel wolumenu 24h',
    desc: 'Bot sam zwiększa częstotliwość i wielkość transakcji, by osiągnąć zadany wolumen dobowy. Włącznik jest w zakładce Sesja.',
    fields: [
      { key: 'volumeTargetUsd', label: 'Docelowy wolumen 24h', type: 'number', unit: 'USD', step: 1000, min: 0 },
      { key: 'volumeTargetMaxSlippagePct', label: 'Maks. poślizg', type: 'number', unit: '%', step: 0.1, min: 0, help: 'Bot nie przepłaci więcej niż ten % ceny rynkowej' },
    ],
  },
];

/** Progi adaptacyjne silnika: globalne (nie per taktyka) — edytują bezpośrednio „trading”, działają niezależnie od aktywnej taktyki. */
const ADAPTIVE_MASTER = {
  key: 'useAdaptiveStrategy',
  label: 'Włącz adaptacyjną strategię',
  type: 'toggle',
  def: false,
  help: 'Bot sam dopasowuje progi taktyki Kontra do zmienności, trendu i płynności rynku. Gdy wyłączone, wszystkie poniższe ustawienia są ignorowane.',
} as const;

const ADAPTIVE_GROUPS: FieldGroup[] = [
  {
    tab: 'Zmienność',
    title: 'Progi zmienności',
    desc: 'Na tej podstawie bot uznaje rynek za spokojny, normalny albo bardzo zmienny.',
    fields: [
      { key: 'adaptiveVolatilityHigh', label: 'Wysoka zmienność od', type: 'number', unit: '%', step: 0.5, min: 0, def: 15 },
      { key: 'adaptiveVolatilityLow', label: 'Niska zmienność do', type: 'number', unit: '%', step: 0.5, min: 0, def: 4 },
    ],
  },
  {
    tab: 'Zmienność',
    title: 'Przy wysokiej zmienności',
    desc: 'Rynek mocno się rusza — bot reaguje szybciej i chętniej.',
    fields: [
      { key: 'adaptiveFlowTriggerDecrementHighVol', label: 'Reakcja po mniejszej liczbie transakcji', type: 'number', step: 1, min: 0, def: 1, help: 'O tyle mniej transakcji z rzędu (min. 2)' },
      { key: 'adaptiveFlowDominanceMultiplierHighVol', label: 'Mnożnik przewagi strony', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.8, help: 'Poniżej 1 = łagodniejszy próg przewagi' },
      { key: 'adaptiveCooldownMultiplierHighVol', label: 'Mnożnik odstępu między zakupami', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.8, help: 'Poniżej 1 = częstsze zakupy' },
    ],
  },
  {
    tab: 'Zmienność',
    title: 'Przy niskiej zmienności',
    desc: 'Rynek stoi — bot jest ostrożniejszy i czeka na mocniejszy sygnał.',
    fields: [
      { key: 'adaptiveFlowTriggerIncrementLowVol', label: 'Reakcja po większej liczbie transakcji', type: 'number', step: 1, min: 0, def: 2, help: 'O tyle więcej transakcji z rzędu (maks. 10)' },
      { key: 'adaptiveFlowDominanceMultiplierLowVol', label: 'Mnożnik przewagi strony', type: 'number', unit: '×', step: 0.05, min: 0, def: 1.4, help: 'Powyżej 1 = ostrzejszy próg przewagi' },
      { key: 'adaptiveCooldownMultiplierLowVol', label: 'Mnożnik odstępu między zakupami', type: 'number', unit: '×', step: 0.05, min: 0, def: 1.3, help: 'Powyżej 1 = rzadsze zakupy' },
    ],
  },
  {
    tab: 'Trend i wolumen',
    title: 'Trend',
    fields: [
      { key: 'adaptiveCooldownMultiplierStrongBullish', label: 'Odstęp przy silnym wzroście', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.7, help: 'Mnożnik odstępu między zakupami' },
      { key: 'adaptiveFlowTriggerIncrementBearish', label: 'Reakcja przy trendzie spadkowym', type: 'number', step: 1, min: 0, def: 1, help: 'O tyle więcej transakcji z rzędu' },
    ],
  },
  {
    tab: 'Trend i wolumen',
    title: 'Skok wolumenu',
    desc: 'Gdy wolumen jest ponad 5× wyższy niż wcześniej, bot może kupować większymi kwotami.',
    fields: [
      { key: 'adaptiveMaxTradeUsdMultiplierHighVolRatio', label: 'Mnożnik maks. kwoty zakupu', type: 'number', unit: '×', step: 0.05, min: 0, def: 1.5 },
      { key: 'adaptiveMinTradeUsdMultiplierHighVolRatio', label: 'Mnożnik min. kwoty zakupu', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.9 },
    ],
  },
  {
    tab: 'Płynność i cisza',
    title: 'Niska płynność',
    desc: 'Gdy płynność jest mniejsza niż 1,5× minimum z Ustawień.',
    fields: [
      { key: 'adaptiveLiquidityMaxPositionRatio', label: 'Maks. zakup jako część płynności', type: 'number', step: 0.005, min: 0, max: 1, def: 0.02, help: '0,02 = najwyżej 2% płynności puli' },
    ],
  },
  {
    tab: 'Płynność i cisza',
    title: 'Mały ruch na rynku',
    desc: 'Gdy w oknie jest za mało transakcji, bot obniża progi i skraca odstęp o połowę.',
    fields: [
      { key: 'adaptiveIdleThresholdSeconds', label: 'Okno sprawdzania ruchu', type: 'number', unit: 's', step: 10, min: 0, def: 300 },
      { key: 'adaptiveIdleMinTrades', label: 'Mały ruch, gdy mniej niż', type: 'number', unit: 'transakcji', step: 1, min: 0, def: 3 },
    ],
  },
  {
    tab: 'Anty-detekcja',
    title: 'Losowe pomijanie zakupów',
    desc: 'Bot czasem odpuszcza sygnał, żeby jego zakupy nie układały się w łatwy do wykrycia wzór.',
    fields: [
      { key: 'antiPatternWindow', label: 'Analizuj ostatnie', type: 'number', unit: 'decyzji', step: 1, min: 0, def: 10 },
      { key: 'antiPatternAllBuysSkipProb', label: 'Szansa pominięcia: same zakupy', type: 'number', step: 0.05, min: 0, max: 1, def: 0.3, help: '0,3 = 30%' },
      { key: 'antiPatternRegularIntervalSkipProb', label: 'Szansa pominięcia: równe odstępy', type: 'number', step: 0.05, min: 0, max: 1, def: 0.6, help: '0,6 = 60%' },
      { key: 'antiPatternCvThreshold', label: 'Odstępy „równe”, gdy CV poniżej', type: 'number', step: 0.01, min: 0, def: 0.15, help: 'Im niżej, tym rzadziej uznaje odstępy za regularne' },
    ],
  },
  {
    tab: 'Wielkość pozycji',
    title: 'Kwota zakupu a zmienność',
    desc: 'Kwota zakupu jest mnożona zależnie od zmienności, ale zawsze mieści się w min./maks. kwocie z Ustawień.',
    fields: [
      { key: 'positionSizeVolatilityHigh', label: 'Wysoka zmienność od', type: 'number', unit: '%', step: 0.5, min: 0, def: 20 },
      { key: 'positionSizeMultiplierHighVol', label: 'Mnożnik przy wysokiej', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.7 },
      { key: 'positionSizeVolatilityLow', label: 'Niska zmienność do', type: 'number', unit: '%', step: 0.5, min: 0, def: 5 },
      { key: 'positionSizeMultiplierLowVol', label: 'Mnożnik przy niskiej', type: 'number', unit: '×', step: 0.05, min: 0, def: 1.2 },
    ],
  },
  {
    tab: 'Inne',
    title: 'Rozłożenie zakupów między portfele',
    fields: [
      { key: 'staggerDelayMultiplier', label: 'Losowość opóźnienia', type: 'number', unit: '×', step: 0.05, min: 0, def: 0.5, help: '0 = portfele kupują w równych odstępach' },
    ],
  },
  {
    tab: 'Inne',
    title: 'Backtest',
    fields: [
      { key: 'backtestCapitalFraction', label: 'Kapitał na jedną transakcję', type: 'number', step: 0.01, min: 0, max: 1, def: 0.1, help: '0,1 = 10% kapitału' },
    ],
  },
];

/** Edycja jednej taktyki Playzone. Gdy taktyka jest aktywna, zapis od razu zmienia zachowanie bota. */
function TacticEditor({ tactic }: { tactic: Tactic }) {
  const trading = useStore((s) => s.settings.trading);
  const allSets = useStore((s) => s.settings.tactics) ?? DEFAULT_TACTICS;
  const isActive = matchesTactic(trading, tactic.set);
  const [draft, setDraft] = useState<TacticSet>(tactic.set);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groups = draft.entryMode === 'counterflow' ? FLOW_GROUPS : GROUPS;
  const tabOf = (g: FieldGroup) => g.tab ?? g.title;
  const tabs = [...new Set(groups.map(tabOf))];
  const [activeTab, setActiveTab] = useState(tabs[0] ?? '');

  useEffect(() => {
    if (!dirty) setDraft(tactic.set);
  }, [tactic.set, dirty]);

  const set = (key: string, v: unknown) => {
    setDraft((d) => ({ ...d, [key]: v }));
    setDirty(true);
  };

  const save = async () => {
    setError(null);
    try {
      // włącznik celu wolumenu zmienia się w zakładce Sesja — starszy szkic nie może go cofnąć
      const next = { ...draft, volumeTargetEnabled: tactic.set.volumeTargetEnabled };
      await api.put('/api/settings/tactics', { ...allSets, [tactic.id]: next });
      // aktywna taktyka: bot od razu przechodzi na nowe reguły
      if (isActive) await api.put('/api/settings/trading', { ...trading, ...next });
      setDirty(false);
      toast(isActive ? `Zapisano „${tactic.name}” — bot używa już nowych reguł` : `Zapisano „${tactic.name}”`, 'ok');
    } catch (err) {
      setError((err as Error).message);
      throw err;
    }
  };

  const activate = async () => {
    await api.put('/api/settings/trading', { ...trading, ...tactic.set });
    toast(`Aktywna taktyka: ${tactic.name}`, 'ok');
  };

  return (
    <Panel
      title={
        <span className="st-title">
          <span className="pz-ico">{tactic.icon}</span>
          {tactic.name}
          {isActive && <span className="pz-badge">aktywna</span>}
        </span>
      }
      info={
        <>
          {tactic.desc}
          {draft.entryMode === 'counterflow' && (
            <p style={{ margin: '8px 0 0' }}>
              Take profit i stop loss bot wylicza sam przy każdej ocenie: ze zmienności ceny (świece albo rozrzut cen ostatnich transakcji) i kosztów wyjścia (prowizja, poślizg, opłata sieci). TP zawsze pokrywa koszty, a na cichym
              rynku jest ciaśniejszy (maks. 12%). Twardy stop loss z Ustawień działa niezależnie.
            </p>
          )}
        </>
      }
      actions={
        <>
          {!isActive && (
            <ActionButton className="btn-sm" disabled={dirty} onClick={activate} title={dirty ? 'Najpierw zapisz zmiany' : 'Bot zacznie używać tej taktyki'}>
              Ustaw jako aktywną
            </ActionButton>
          )}
          {dirty && (
            <button className="btn btn-ghost btn-sm" onClick={() => (setDraft(tactic.set), setDirty(false), setError(null))}>
              Odrzuć zmiany
            </button>
          )}
          <ActionButton className="btn-primary btn-sm" disabled={!dirty} onClick={save}>
            Zapisz
          </ActionButton>
        </>
      }
    >
      {error && (
        <div className="err-box" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}
      <div className="form-tabs">
        <Tabs tabs={tabs.map((t) => [t, t] as [string, ReactNode])} value={activeTab} onChange={setActiveTab} />
      </div>
      {groups
        .filter((g) => tabOf(g) === activeTab)
        .map((g) => (
          <div className="form-section" key={g.title}>
            {g.tab && <h4>{g.title}</h4>}
            <div className="form-grid form-aligned">
              {g.fields.map((f) => (
                <label className="field" key={f.key} style={f.type === 'scenarios' ? { gridColumn: '1 / -1' } : undefined}>
                  <span className="field-label">
                    {f.label}
                    {'help' in f && f.help && <InfoTip>{f.help}</InfoTip>}
                  </span>
                  <FieldInput field={f} value={(draft as unknown as Record<string, unknown>)[f.key]} onChange={(v) => set(f.key, v)} />
                </label>
              ))}
            </div>
          </div>
        ))}
    </Panel>
  );
}

/** Zakładka „Strategia”: ustawienia taktyk, które wybierasz w Playzone. */
export function Strategy() {
  const tactics = useTactics();
  return (
    <div className="big-ui">
      <PageHeader
        icon={
          <svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <circle cx="12" cy="12" r="5" />
            <circle cx="12" cy="12" r="1" fill="currentColor" />
          </svg>
        }
        title="Strategia"
        desc="Ustawienia taktyk z Playzone: kiedy bot kupuje i kiedy sprzedaje. Kwoty transakcji i limity ryzyka są w Ustawieniach."
      />
      {tactics.map((t) => (
        <TacticEditor key={t.id} tactic={t} />
      ))}
      <SettingsForm section="trading" title="Strategia adaptacyjna" groups={ADAPTIVE_GROUPS} master={ADAPTIVE_MASTER} tabbed />
      <div className="setup-exit">
        <ActionButton className="btn-lg" onClick={() => api.post('/api/settings/tactics/reset')} success="Przywrócono domyślne taktyki">
          Przywróć domyślne taktyki
        </ActionButton>
        <InfoTip>Przywraca wartości wszystkich taktyk. Nie zmienia aktualnie używanych ustawień bota.</InfoTip>
      </div>
    </div>
  );
}
