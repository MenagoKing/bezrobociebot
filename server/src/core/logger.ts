import fs from 'node:fs';
import path from 'node:path';
import { pino } from 'pino';
import { env } from '../config/env.ts';

const LOG_DIR = path.join(env.dataDir, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'app.log');
const MAX_LOG_BYTES = 20 * 1024 * 1024;
const KEEP_ROTATED = 5;

function rotateIfLarge(): void {
  try {
    if (!fs.existsSync(LOG_FILE) || fs.statSync(LOG_FILE).size < MAX_LOG_BYTES) return;
    for (let i = KEEP_ROTATED - 1; i >= 1; i--) {
      const from = `${LOG_FILE}.${i}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${LOG_FILE}.${i + 1}`);
    }
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {
    // rotacja nie może zatrzymać startu
  }
}

fs.mkdirSync(LOG_DIR, { recursive: true });
rotateIfLarge();

/** Odszyfrowane sekrety (np. prywatne adresy RPC z kluczem) — wycinane dosłownie z logów i komunikatów błędów. */
const secretValues = new Set<string>();

export function registerSecretValue(value: string | null | undefined): void {
  if (value && value.length >= 12) secretValues.add(value);
}

export function forgetSecretValue(value: string | null | undefined): void {
  if (value) secretValues.delete(value);
}

/**
 * Wycina klucze API z adresów URL: zarejestrowane sekrety dosłownie, a na wypadek nieznanych — typowe formaty
 * dostawców RPC (klucz w ścieżce po /v2/ lub /v3/ jak Alchemy i Infura, token QuickNode, parametry apiKey/dkey).
 * Działa na każdej linii logu, więc nie rusza podpisów transakcji ani adresów portfeli.
 */
export function redactUrls(text: string): string {
  let out = text;
  for (const v of secretValues) if (out.includes(v)) out = out.split(v).join('[REDACTED_URL]');
  return out
    .replace(/((?:api[-_]?key|apikey|dkey|access[-_]?token|auth[-_]?token)=)[^&\s"'\\]+/gi, '$1[REDACTED]')
    .replace(/(\/v[0-9]\/)[A-Za-z0-9_-]{16,}/g, '$1[REDACTED]')
    .replace(/(\.quiknode\.pro\/)[A-Za-z0-9_-]{16,}/gi, '$1[REDACTED]');
}

/**
 * Usuwa z tekstu rzeczy przypominające sekrety: klucze prywatne (base58 64 B / tablica 64 liczb),
 * klucze API w URL-ach, nagłówki autoryzacji.
 */
export function sanitize(text: string): string {
  return redactUrls(text)
    .replace(/(authorization:\s*)\S+/gi, '$1[REDACTED]')
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{80,90}\b/g, '[REDACTED_64B]')
    .replace(/\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/g, '[REDACTED_KEY]');
}

export const logger = pino(
  {
    level: env.logLevel,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    // klucze API w adresach RPC (np. w komunikatach błędów viem) nie trafiają ani na konsolę, ani do pliku logu
    hooks: { streamWrite: (line: string) => redactUrls(line) },
    redact: {
      paths: [
        'req.headers.cookie',
        'req.headers.authorization',
        'res.headers["set-cookie"]',
        '*.password',
        '*.newPassword',
        '*.privateKey',
        '*.secretKey',
        '*.secret',
        '*.mnemonic',
      ],
      censor: '[REDACTED]',
    },
  },
  pino.multistream([
    { stream: process.stdout },
    { stream: pino.destination({ dest: LOG_FILE, mkdir: true, sync: false }) },
  ]),
);

export type Logger = typeof logger;
export { LOG_FILE };
