export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

/** Ekran serwera tej osoby („Mój ekran” na górnym pasku) — okna logowania kont otwierają się na nim. Zapamiętany w tej przeglądarce. */
export const SCREEN_KEY = 'soldesk.screen';
export function myScreen(): number | null {
  try {
    const n = Number(localStorage.getItem(SCREEN_KEY));
    return Number.isInteger(n) && n >= 1 && n <= 9 ? n : null;
  } catch {
    return null;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const screen = myScreen();
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: {
      'x-requested-with': 'soldesk',
      ...(screen ? { 'x-soldesk-screen': String(screen) } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/')) onUnauthorized?.();
    // serwer nie zna tej ścieżki API = działa starsza wersja niż panel (np. kod zaktualizowany bez restartu)
    if (res.status === 404 && data?.error === 'Nie znaleziono') {
      throw new ApiError('Serwer działa na starszej wersji niż panel — zrestartuj go (Ctrl+C w terminalu, potem npm.cmd start).', 404);
    }
    throw new ApiError((data && data.error) || `HTTP ${res.status}`, res.status);
  }
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body: unknown = {}) => request<T>('POST', url, body),
  put: <T>(url: string, body: unknown) => request<T>('PUT', url, body),
  del: <T>(url: string) => request<T>('DELETE', url),
};
