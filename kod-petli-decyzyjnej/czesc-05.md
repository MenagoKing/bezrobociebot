# SolDesk — kod pętli decyzyjnej, część 5/5

## 4. Odniesienia do `useAdaptiveStrategy`, `adaptive*`, `antiPattern*` (ciąg dalszy)

- **Sekcja panelu z ostatniego commita (HEAD) — `web/src/pages/Strategy.tsx`** (web/src/pages/Strategy.tsx @ HEAD, linie 75–184)

```ts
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
```

- **Wyświetlenie sekcji w panelu (HEAD) — `web/src/pages/Strategy.tsx`** (web/src/pages/Strategy.tsx @ HEAD, linie 308–308)

```ts
      <SettingsForm section="trading" title="Strategia adaptacyjna" groups={ADAPTIVE_GROUPS} master={ADAPTIVE_MASTER} tabbed />
```
