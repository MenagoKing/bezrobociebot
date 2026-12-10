// Zdjęcia do calloutów na pump.fun: zapisane w panelu, losowane do posta z małą szansą (wspólne dla panelu i serwera).

/** szansa, że do danego posta na pump.fun bot dołączy losowe zdjęcie z zapisanych */
export const CALLOUT_IMAGE_CHANCE = 0.1;
export const CALLOUT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const CALLOUT_IMAGE_MAX_COUNT = 300;

export const CALLOUT_IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export interface CalloutImage {
  /** nazwa pliku na serwerze (też identyfikator w API) */
  name: string;
  /** nazwa pliku, pod którą zdjęcie zostało dodane */
  original: string;
  bytes: number;
  addedAt: string;
}
