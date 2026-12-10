// Profil konta na fomo ma adres fomo.family/<nazwa użytkownika> — nazwy nie da się wyliczyć z adresu portfela.

export const FOMO_USER_RE = /^[A-Za-z0-9_.-]{1,40}$/;

/** Nazwa użytkownika z tego, co wpisał użytkownik: sama nazwa, @nazwa albo link do profilu. null = to nie jest profil. */
export function parseFomoUser(input: string): string | null {
  const name = input
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?fomo\.family\//i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/^@/, '');
  // „tokens” to strony tokenów, nie profil
  return FOMO_USER_RE.test(name) && !/^(tokens|\.+)$/i.test(name) && !/^fomo\.family$/i.test(name) ? name : null;
}

export const fomoProfileUrl = (user: string | undefined): string => `https://fomo.family/${user ? encodeURIComponent(user) : ''}`;
