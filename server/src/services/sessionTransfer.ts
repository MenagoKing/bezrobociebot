import fs from 'node:fs';
import path from 'node:path';
import puppeteer, { type Cookie, type CookieData } from 'puppeteer';
import type { Vault } from '../security/vault.ts';
import { LEAN_CHROME_ARGS, LOGGED_IN_MARKER, NO_SANDBOX, SYSTEM_CHROME } from './pumpCalloutBrowser.ts';

// Przenoszenie logowań kont (pump.fun, GMGN, FOMO) na inny komputer. Ciasteczka w profilu Chrome są zaszyfrowane
// kluczem systemu, więc skopiowany profil ich nie odczyta. Eksport zapisuje je w profilu zaszyfrowane kluczem
// głównym SolDesk; import na nowym komputerze wkłada je z powrotem. localStorage i IndexedDB jadą z plikami profilu.

export const SESSION_FILE = '.soldesk-session.enc';
export const PROFILE_DIRS = ['pumpfun-chrome', 'gmgn-chrome', 'fomo-chrome'];
/**
 * Ciasteczko „do zamknięcia przeglądarki” nie przetrwałoby importu (zamykamy ją zaraz po nim) — dostaje ten termin.
 * Uwaga: zwykle takich ciasteczek w ogóle nie ma przy eksporcie, bo giną wraz z zatrzymaniem bota.
 */
const SESSION_COOKIE_TTL_SEC = 30 * 24 * 60 * 60;

export interface CookieBrowser {
  cookies(): Promise<Cookie[]>;
  setCookie(...cookies: CookieData[]): Promise<void>;
  close(): Promise<void>;
}

export interface TransferOptions {
  dataDir: string;
  vault: Vault;
  open?: (profileDir: string) => Promise<CookieBrowser>;
  log?: (line: string) => void;
  now?: () => number;
}

export interface TransferResult {
  done: string[];
  /** profile bez ciasteczek (nie ma czego przenosić) */
  empty: string[];
  failed: { profile: string; error: string }[];
}

export function openProfile(profileDir: string): Promise<CookieBrowser> {
  return puppeteer.launch({
    headless: true, // nie wchodzimy na żadną stronę — tylko odczyt i zapis ciasteczek profilu
    userDataDir: profileDir,
    ...(SYSTEM_CHROME ? { executablePath: SYSTEM_CHROME } : {}),
    args: [...(NO_SANDBOX ? ['--no-sandbox', '--disable-setuid-sandbox'] : []), '--disable-dev-shm-usage', '--disable-extensions', '--disable-gpu', '--no-first-run', ...LEAN_CHROME_ARGS],
    ignoreDefaultArgs: ['--enable-automation'],
  });
}

/** Profile kont (ścieżka względem katalogu danych, zawsze z „/” — ta sama na Windows i Linuksie) zawierające dany plik. */
export function listProfiles(dataDir: string, marker: string): string[] {
  return PROFILE_DIRS.flatMap((platform) => {
    const root = path.join(dataDir, platform);
    if (!fs.existsSync(root)) return [];
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, marker)))
      .map((e) => `${platform}/${e.name}`);
  });
}

export function toCookieData(c: Cookie, nowSec: number): CookieData {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    ...(c.sameSite ? { sameSite: c.sameSite } : {}),
    ...(c.priority ? { priority: c.priority } : {}),
    ...(c.sourceScheme ? { sourceScheme: c.sourceScheme } : {}),
    ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
    expires: c.session || c.expires <= 0 ? nowSec + SESSION_COOKIE_TTL_SEC : c.expires,
  };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0]!;
const aad = (profile: string) => `session:${profile}`;

async function withBrowser<T>(opts: TransferOptions, profile: string, work: (b: CookieBrowser) => Promise<T>): Promise<T> {
  const browser = await (opts.open ?? openProfile)(path.join(opts.dataDir, profile));
  try {
    return await work(browser);
  } finally {
    await browser.close(); // dopiero zamknięcie utrwala ciasteczka na dysku
  }
}

/** Zapisuje ciasteczka każdego zalogowanego profilu do zaszyfrowanego pliku w tym profilu. */
export async function exportSessions(opts: TransferOptions): Promise<TransferResult> {
  const result: TransferResult = { done: [], empty: [], failed: [] };
  const nowSec = Math.floor((opts.now ?? Date.now)() / 1000);
  // po kolei — kilkadziesiąt przeglądarek naraz zapchałoby pamięć
  for (const profile of listProfiles(opts.dataDir, LOGGED_IN_MARKER)) {
    const file = path.join(opts.dataDir, profile, SESSION_FILE);
    try {
      fs.rmSync(file, { force: true }); // nie zostawiamy pliku ze starszego eksportu, gdy ten się nie uda
      const cookies = await withBrowser(opts, profile, async (b) => (await b.cookies()).map((c) => toCookieData(c, nowSec)));
      if (cookies.length === 0) {
        result.empty.push(profile);
        opts.log?.(`${profile}: brak ciasteczek`);
        continue;
      }
      fs.writeFileSync(file, opts.vault.encrypt(JSON.stringify(cookies), aad(profile)), { mode: 0o600 });
      result.done.push(profile);
      opts.log?.(`${profile}: zapisano ${cookies.length} ciasteczek`);
    } catch (err) {
      result.failed.push({ profile, error: message(err) });
      opts.log?.(`${profile}: BŁĄD — ${message(err)}`);
    }
  }
  return result;
}

/** Wkłada ciasteczka z plików eksportu do profili; udany plik kasuje, nieudany zostaje do ponowienia. */
export async function importSessions(opts: TransferOptions): Promise<TransferResult> {
  const result: TransferResult = { done: [], empty: [], failed: [] };
  for (const profile of listProfiles(opts.dataDir, SESSION_FILE)) {
    const file = path.join(opts.dataDir, profile, SESSION_FILE);
    try {
      let cookies: CookieData[];
      try {
        cookies = JSON.parse(opts.vault.decrypt(fs.readFileSync(file, 'utf8'), aad(profile))) as CookieData[];
      } catch {
        throw new Error('nie można odszyfrować — inny klucz główny (master.key / MASTER_KEY) niż przy eksporcie');
      }
      const rejected = await withBrowser(opts, profile, async (b) => {
        try {
          await b.setCookie(...cookies);
          return 0;
        } catch {
          // jedno odrzucone ciasteczko wywraca całą paczkę — wtedy po jednym
          let bad = 0;
          for (const c of cookies) await b.setCookie(c).catch(() => bad++);
          return bad;
        }
      });
      if (rejected > 0) throw new Error(`Chrome odrzucił ${rejected} z ${cookies.length} ciasteczek (reszta zapisana)`);
      fs.rmSync(file);
      result.done.push(profile);
      opts.log?.(`${profile}: wczytano ${cookies.length} ciasteczek`);
    } catch (err) {
      result.failed.push({ profile, error: message(err) });
      opts.log?.(`${profile}: BŁĄD — ${message(err)}`);
    }
  }
  return result;
}

/** Usuwa pliki eksportu (np. na starym komputerze po skopiowaniu danych). */
export function cleanSessionFiles(dataDir: string): number {
  const profiles = listProfiles(dataDir, SESSION_FILE);
  for (const p of profiles) fs.rmSync(path.join(dataDir, p, SESSION_FILE), { force: true });
  return profiles.length;
}
