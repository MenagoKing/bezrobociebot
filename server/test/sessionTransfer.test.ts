import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Cookie, CookieData } from 'puppeteer';
import { Vault } from '../src/security/vault.ts';
import { LOGGED_IN_MARKER } from '../src/services/pumpCalloutBrowser.ts';
import { cleanSessionFiles, exportSessions, importSessions, SESSION_FILE, type CookieBrowser } from '../src/services/sessionTransfer.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-st-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function profile(rel: string, loggedIn: boolean): void {
  fs.mkdirSync(path.join(dir, rel), { recursive: true });
  if (loggedIn) fs.writeFileSync(path.join(dir, rel, LOGGED_IN_MARKER), '1');
}
const cookie = (name: string, extra: Partial<Cookie> = {}) =>
  ({ name, value: 'TAJNA-WARTOSC', domain: '.pump.fun', path: '/', expires: 2_000_000_000, size: 1, secure: true, httpOnly: true, session: false, ...extra }) as Cookie;

/** Atrapa Chrome: ciasteczka per profil. */
function fakeChrome(jar: Map<string, Cookie[]>, set: Map<string, CookieData[]>, reject = new Set<string>()) {
  return async (profileDir: string): Promise<CookieBrowser> => {
    const key = path.relative(dir, profileDir).replaceAll('\\', '/');
    return {
      cookies: async () => jar.get(key) ?? [],
      setCookie: async (...cookies) => {
        if (cookies.some((c) => reject.has(c.name))) throw new Error('Invalid cookie fields');
        set.set(key, [...(set.get(key) ?? []), ...cookies]);
      },
      close: async () => undefined,
    };
  };
}

test('sesje kont: eksport tylko zalogowanych profili, plik zaszyfrowany, import tym samym kluczem', async () => {
  const vault = Vault.forTests(randomBytes(32));
  profile('pumpfun-chrome/A', true);
  profile('gmgn-chrome/B', true);
  profile('fomo-chrome/C', false);
  const jar = new Map([['pumpfun-chrome/A', [cookie('auth'), cookie('tymczasowe', { session: true, expires: -1 })]]]);
  const set = new Map<string, CookieData[]>();
  const now = () => 1_000_000_000_000;

  const exported = await exportSessions({ dataDir: dir, vault, open: fakeChrome(jar, set), now });
  assert.deepEqual([exported.done, exported.empty, exported.failed], [['pumpfun-chrome/A'], ['gmgn-chrome/B'], []]);
  const file = path.join(dir, 'pumpfun-chrome/A', SESSION_FILE);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('TAJNA'));

  // obcy klucz: nic nie wchodzi, plik zostaje
  const wrong = await importSessions({ dataDir: dir, vault: Vault.forTests(randomBytes(32)), open: fakeChrome(jar, set) });
  assert.match(wrong.failed[0]!.error, /klucz główny/);
  assert.equal(set.size, 0);
  assert.ok(fs.existsSync(file));

  // odrzucone ciasteczko: reszta wchodzi, plik zostaje do ponowienia
  const partial = await importSessions({ dataDir: dir, vault, open: fakeChrome(jar, set, new Set(['auth'])) });
  assert.match(partial.failed[0]!.error, /1 z 2/);
  assert.ok(fs.existsSync(file));
  set.clear();

  const imported = await importSessions({ dataDir: dir, vault, open: fakeChrome(jar, set) });
  assert.deepEqual(imported.done, ['pumpfun-chrome/A']);
  assert.deepEqual(
    set.get('pumpfun-chrome/A')!.map((c) => [c.name, c.value, c.expires]),
    [
      ['auth', 'TAJNA-WARTOSC', 2_000_000_000],
      ['tymczasowe', 'TAJNA-WARTOSC', 1_000_000_000 + 30 * 24 * 60 * 60],
    ],
  );
  assert.ok(!fs.existsSync(file), 'po udanym imporcie plik znika');

  await exportSessions({ dataDir: dir, vault, open: fakeChrome(jar, set), now });
  assert.equal(cleanSessionFiles(dir), 1);
  assert.ok(!fs.existsSync(file));
});
