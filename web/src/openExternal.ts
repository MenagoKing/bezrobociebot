import { api } from './api.ts';

/** Otwiera adres w przeglądarce użytkownika (przez serwer panelu; awaryjnie nowa karta). */
export async function openExternal(url: string): Promise<void> {
  try {
    await api.post('/api/open-external', { url });
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
