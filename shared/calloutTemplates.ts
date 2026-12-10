// Szablony calloutów: dzielenie wklejonej listy, uzupełnianie {ticker} i losowanie (wspólne dla panelu i serwera).

export const CALLOUT_TEMPLATE_MAX_COUNT = 500;
export const CALLOUT_TEMPLATE_MAX_LENGTH = 2000;
/** najwięcej sekcji (każda: własne szablony i zdjęcia) */
export const CALLOUT_SECTION_MAX_COUNT = 20;

/** „lines” = każda linia to osobny szablon; „blocks” = szablony (także wielolinijkowe) oddzielone pustą linią albo „---”. */
export type TemplateSplitMode = 'lines' | 'blocks';

export function splitTemplates(text: string, mode: TemplateSplitMode): string[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const parts = mode === 'lines' ? normalized.split('\n') : normalized.split(/\n(?:[ \t]*(?:-{3,})?[ \t]*\n)+|^[ \t]*-{3,}[ \t]*$/m);
  return parts.map((p) => p.trim()).filter((p) => p !== '' && !/^-{3,}$/.test(p));
}

/** Uzupełnia {ticker}. Zwraca null, gdy w tekście zostałoby niewypełnione pole {…} — takiego tekstu nie wolno opublikować. */
export function fillTemplate(body: string, symbol: string | null): string | null {
  const ticker = symbol?.replace(/^\$+/, '').trim();
  const filled = ticker ? body.replace(/\{ticker\}/gi, () => `$${ticker}`) : body;
  return /\{[a-z0-9_]+\}/i.test(filled) ? null : filled.trim();
}

/** Losuje jeden z tekstów, w miarę możliwości inny niż poprzedni. */
export function pickRandom(texts: string[], previous: string | null, random: () => number = Math.random): string | null {
  const others = texts.filter((t) => t !== previous);
  const pool = others.length > 0 ? others : texts;
  return pool[Math.floor(random() * pool.length)] ?? null;
}
