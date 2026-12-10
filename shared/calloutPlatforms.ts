// Progi widoczności calloutów na platformach i reguły, które portfele mogą publikować (wspólne dla panelu i serwera).

/**
 * FOMO: thesis widać w feedzie tokena tylko wtedy, gdy pozycja autora przekracza filtr widza — domyślnie ok. 1000 USDC,
 * a nawet przy najniższym ustawieniu ok. 10 USDC. Mniejsze pozycje: thesis zostaje, ale w feedzie tokena jej nie widać
 * (help.fomo.family, „Posting a thesis”).
 */
export const FOMO_MIN_VISIBLE_USD = 10;

/**
 * GMGN: callout wymaga posiadania tokena za co najmniej próg w chwili publikacji (i połączonego konta X). Próg zależy
 * od tokena i pokazuje go panel calloutu (przykład z bloga GMGN: „Hold at least $8.00”); najniższy spotykany ok. 2 USD.
 */
export const GMGN_MIN_HOLD_USD = 2;

/** Które portfele mogą publikować callouty na platformie. */
export type CalloutTierRule = 'all' | 'premium' | 'standard';
export const CALLOUT_TIER_RULES: CalloutTierRule[] = ['all', 'premium', 'standard'];
export const CALLOUT_TIER_LABEL: Record<CalloutTierRule, string> = { all: 'wszystkie', premium: 'tylko premium', standard: 'tylko zwykłe' };

/** Czy portfel danego poziomu może publikować przy tej regule. */
export function tierAllowed(rule: CalloutTierRule, tier: 'standard' | 'premium' | undefined): boolean {
  return rule === 'all' || rule === (tier ?? 'standard');
}
