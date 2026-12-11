import { z } from 'zod';

// Hamulec auto-calloutów przy dużym spadku ceny tokena. 9–10.12 (Xanai, ~78% w dół) bot opublikował 632 callouty
// i każdy kupował pozycję, która zaraz traciła — ok. $570 straty na samych calloutach. Callout w trakcie zjazdu ceny
// nic nie daje, a pozycje pod niego tracą najwięcej, więc:
//  - WSTRZYMANIE: cena spadła o `dropPct`% od najwyższej z ostatnich `windowMin` minut;
//  - WZNOWIENIE: od dołka minęło `calmMin` minut bez nowego minimum i cena odbiła o `reboundPct`% od dołka (dno
//    potwierdzone). Po wznowieniu spadek liczymy od nowa, od dołka — stary szczyt nie wstrzymuje od razu ponownie.
// Bez ceny (feed nie odpowiada) niczego nie zmieniamy: aktywny hamulec trzyma, nieaktywny nie wstrzymuje.

export const dropGuardSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** o ile % od szczytu w oknie musi spaść cena, żeby wstrzymać callouty */
    dropPct: z.number().min(5).max(90).default(25),
    /** z ilu ostatnich minut brany jest szczyt */
    windowMin: z.number().int().min(10).max(1440).default(180),
    /** o ile % od dołka musi odbić cena, żeby wznowić */
    reboundPct: z.number().min(1).max(200).default(8),
    /** ile minut bez nowego dołka przed wznowieniem */
    calmMin: z.number().int().min(1).max(720).default(15),
  })
  .prefault({});
export type DropGuardConfig = z.infer<typeof dropGuardSchema>;

/** co ile najczęściej zapisujemy próbkę ceny (gęściej nie ma sensu, a zapis w meta rośnie) */
export const DROP_GUARD_SAMPLE_MS = 20_000;
/**
 * Mediana z tylu ostatnich cen (~1 min przy próbce co 20 s). Symulacja na cenach Xanai z 9–10.12: pojedyncze ceny
 * 5–8× poniżej rynku wstrzymywały callouty bez powodu i zaniżały dołek, więc wznowienie przychodziło za łatwo.
 */
export const SMOOTH_N = 3;
/** surowe ceny starsze niż to nie wchodzą do mediany (po przerwie w feedzie stara cena nie może udawać bieżącej) */
export const SMOOTH_MAX_AGE_MS = 90_000;
/**
 * Których platform dotyczy hamulec (11.12: na razie tylko pump.fun i GMGN — FOMO dostanie osobny mechanizm).
 * Lista platform jest w calloutAuto.ts (DROP_GUARD_PLATFORMS); tu tylko etykieta do komunikatów.
 */
export const DROP_GUARD_SCOPE = 'pump.fun i GMGN';

/**
 * Mediana; przy parzystej liczbie cen (np. 2 świeże po przerwie w feedzie) — ta ze środkowych, która jest bliżej
 * poprzedniej ceny. Średnia z [70, 10] dawałaby 40, czyli skok i tak przesuwałby cenę.
 */
function median(xs: number[], prev: number | null): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  if (s.length % 2) return s[m]!;
  const lo = s[m - 1]!;
  const hi = s[m]!;
  if (prev === null) return hi;
  return Math.abs(lo - prev) <= Math.abs(hi - prev) ? lo : hi;
}

interface Sample {
  t: number;
  p: number;
}

export interface DropGuardPause {
  since: number;
  peak: number;
  peakAt: number;
  low: number;
  lowAt: number;
}

export interface DropGuardState {
  key: string | null;
  /** ostatnie surowe ceny (do mediany) — pojedynczy skok ceny (duża transakcja, błąd feedu) nie wstrzymuje ani nie zaniża dołka */
  raw?: Sample[];
  /** ceny po wygładzeniu (mediana z ostatnich SMOOTH_N surowych) w oknie */
  samples: Sample[];
  paused: DropGuardPause | null;
  /** ostatnia zmiana stanu (wstrzymanie / wznowienie) — do panelu */
  lastEvent: { at: number; kind: 'pause' | 'resume'; text: string } | null;
}

export interface DropGuardStatus {
  enabled: boolean;
  paused: boolean;
  /** ostatnia znana cena i kiedy (null = jeszcze brak) */
  price: number | null;
  priceAt: number | null;
  /** szczyt w oknie i spadek od niego (%) — gdy nie wstrzymane */
  peak: number | null;
  dropFromPeakPct: number | null;
  /** wstrzymane: od kiedy, dołek i co jeszcze musi się stać */
  pausedSince: number | null;
  low: number | null;
  reboundFromLowPct: number | null;
  calmLeftMin: number | null;
  /** krótki opis stanu po polsku */
  text: string;
  lastEvent: DropGuardState['lastEvent'];
}

export type DropGuardChange = { kind: 'pause' | 'resume'; text: string } | null;

const pct = (a: number, b: number) => (b > 0 ? (a / b - 1) * 100 : 0);
/** „sprzed 12 min” / „sprzed 2 h 5 min” / „sprzed chwili” */
function ago(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'sprzed chwili';
  return m < 60 ? `sprzed ${m} min` : `sprzed ${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
const fmtPct = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`;
/** cena w czytelnym zapisie (tokeny po ułamku centa) */
export function fmtPrice(p: number): string {
  if (!(p > 0)) return '$0';
  if (p >= 1) return `$${p.toFixed(2)}`;
  const digits = Math.min(12, Math.max(2, 3 - Math.floor(Math.log10(p))));
  return `$${p.toFixed(digits)}`;
}

export function emptyDropGuardState(): DropGuardState {
  return { key: null, raw: [], samples: [], paused: null, lastEvent: null };
}

/** Odczyt zapisu z meta (uszkodzony albo stary = pusty stan). */
export function loadDropGuardState(raw: string | null): DropGuardState {
  try {
    const s = JSON.parse(raw ?? 'null') as DropGuardState | null;
    if (s && Array.isArray(s.samples)) {
      return {
        key: typeof s.key === 'string' ? s.key : null,
        raw: Array.isArray(s.raw) ? s.raw.filter((x) => x && Number.isFinite(x.t) && x.p > 0).slice(-SMOOTH_N) : [],
        samples: s.samples.filter((x) => x && Number.isFinite(x.t) && x.p > 0),
        paused: s.paused && s.paused.low > 0 && s.paused.peak > 0 ? s.paused : null,
        lastEvent: s.lastEvent ?? null,
      };
    }
  } catch {}
  return emptyDropGuardState();
}

/**
 * Nowa cena celu. `key` — cel calloutów (sesja / CA): zmiana celu czyści historię i hamulec. Zwraca zmianę stanu
 * (wstrzymanie / wznowienie) albo null. Stan jest zmieniany w miejscu.
 */
export function observePrice(s: DropGuardState, cfg: DropGuardConfig, key: string, t: number, rawPrice: number): DropGuardChange {
  if (!(rawPrice > 0) || !Number.isFinite(rawPrice)) return null;
  if (s.key !== key) {
    s.key = key;
    s.raw = [];
    s.samples = [];
    s.paused = null;
  }
  const last = s.samples[s.samples.length - 1];
  if (last && t < last.t) return null; // próbka spóźniona — pomijamy
  s.raw = [...(s.raw ?? []).filter((x) => x.t >= t - SMOOTH_MAX_AGE_MS), { t, p: rawPrice }].slice(-SMOOTH_N);
  const price = median(
    s.raw.map((x) => x.p),
    last?.p ?? null,
  );
  s.samples.push({ t, p: price });
  const from = t - cfg.windowMin * 60_000;
  s.samples = s.samples.filter((x) => x.t >= from);

  if (!cfg.enabled) {
    if (!s.paused) return null;
    s.paused = null;
    return event(s, t, 'resume', `Hamulec spadku wyłączony — callouty ${DROP_GUARD_SCOPE} wznowione.`);
  }

  if (s.paused) {
    const ps = s.paused;
    if (price < ps.low) {
      ps.low = price;
      ps.lowAt = t;
    }
    const calm = t - ps.lowAt >= cfg.calmMin * 60_000;
    const rebound = pct(price, ps.low);
    if (calm && rebound >= cfg.reboundPct) {
      // nowy punkt odniesienia: od dołka — inaczej stary szczyt w oknie wstrzymałby callouty od razu ponownie
      s.samples = s.samples.filter((x) => x.t >= ps.lowAt);
      s.paused = null;
      return event(
        s,
        t,
        'resume',
        `Callouty ${DROP_GUARD_SCOPE} wznowione: cena odbiła ${fmtPct(rebound)} od dołka ${fmtPrice(ps.low)} i od ${Math.round((t - ps.lowAt) / 60_000)} min nie ma nowego minimum (teraz ${fmtPrice(price)}).`,
      );
    }
    return null;
  }

  const top = s.samples.reduce((a, b) => (b.p > a.p ? b : a));
  const drop = -pct(price, top.p);
  if (drop >= cfg.dropPct) {
    s.paused = { since: t, peak: top.p, peakAt: top.t, low: price, lowAt: t };
    return event(
      s,
      t,
      'pause',
      `Callouty ${DROP_GUARD_SCOPE} wstrzymane: cena spadła ${fmtPct(-drop)} od szczytu ${fmtPrice(top.p)} ${ago(t - top.t)} (teraz ${fmtPrice(price)}). Wznowię, gdy cena odbije o ${cfg.reboundPct}% od dołka i przez ${cfg.calmMin} min nie spadnie niżej.`,
    );
  }
  return null;
}

function event(s: DropGuardState, at: number, kind: 'pause' | 'resume', text: string): DropGuardChange {
  s.lastEvent = { at, kind, text };
  return { kind, text };
}

/** Czy hamulec wstrzymuje teraz callouty na tym celu. */
export function isPaused(s: DropGuardState, cfg: DropGuardConfig, key: string | null): boolean {
  return cfg.enabled && !!s.paused && s.key === key;
}

/** Stan dla panelu. */
export function dropGuardStatus(s: DropGuardState, cfg: DropGuardConfig, key: string | null, now: number): DropGuardStatus {
  const mine = s.key === key && key !== null;
  const samples = mine ? s.samples : [];
  const last = samples[samples.length - 1] ?? null;
  const base: DropGuardStatus = {
    enabled: cfg.enabled,
    paused: false,
    price: last?.p ?? null,
    priceAt: last?.t ?? null,
    peak: null,
    dropFromPeakPct: null,
    pausedSince: null,
    low: null,
    reboundFromLowPct: null,
    calmLeftMin: null,
    text: '',
    lastEvent: mine ? s.lastEvent : null,
  };
  if (!cfg.enabled) return { ...base, text: `Hamulec spadku wyłączony — callouty ${DROP_GUARD_SCOPE} idą niezależnie od ceny.` };
  if (!key) return { ...base, text: 'Brak tokena — hamulec czeka na cel calloutów.' };
  if (!last) return { ...base, text: 'Czekam na pierwszą cenę tokena.' };
  if (mine && s.paused) {
    const ps = s.paused;
    const rebound = pct(last.p, ps.low);
    const calmLeft = Math.max(0, cfg.calmMin - (now - ps.lowAt) / 60_000);
    const need: string[] = [];
    if (rebound < cfg.reboundPct) need.push(`odbicia o ${cfg.reboundPct}% od dołka (jest ${fmtPct(rebound)})`);
    if (calmLeft > 0) need.push(`jeszcze ${Math.ceil(calmLeft)} min bez nowego dołka`);
    return {
      ...base,
      paused: true,
      peak: ps.peak,
      dropFromPeakPct: pct(last.p, ps.peak),
      pausedSince: ps.since,
      low: ps.low,
      reboundFromLowPct: rebound,
      calmLeftMin: calmLeft,
      text: `${DROP_GUARD_SCOPE} wstrzymane (FOMO publikuje dalej): cena ${fmtPct(pct(last.p, ps.peak))} od szczytu ${fmtPrice(ps.peak)}, dołek ${fmtPrice(ps.low)}. Wznowię po: ${need.join(' i ') || 'następnej cenie'}.`,
    };
  }
  const top = samples.reduce((a, b) => (b.p > a.p ? b : a));
  const drop = pct(last.p, top.p);
  return {
    ...base,
    peak: top.p,
    dropFromPeakPct: drop,
    text: `Działa: cena ${fmtPct(drop)} od szczytu z ostatnich ${cfg.windowMin} min (próg wstrzymania −${cfg.dropPct}%, dotyczy ${DROP_GUARD_SCOPE}).`,
  };
}
