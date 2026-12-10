import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableScreens, hiddenWindowDisplay, loginWindowArgs, pumpProxyArgs, screenDisplay } from '../src/services/pumpCalloutBrowser.ts';

// Cloudflare na pump.fun odcina adresy serwerowni — przeglądarki kont pump.fun mogą iść przez proxy (np. tunel do domu).
test('PUMP_PROXY: bez ustawienia Chrome bez proxy, z ustawieniem — --proxy-server', () => {
  assert.deepEqual(pumpProxyArgs({}), []);
  assert.deepEqual(pumpProxyArgs({ PUMP_PROXY: '   ' }), []);
  assert.deepEqual(pumpProxyArgs({ PUMP_PROXY: ' socks5://127.0.0.1:1080 ' }), ['--proxy-server=socks5://127.0.0.1:1080']);
});

// Szeroki ekran serwera, kilka osób loguje konta naraz: okna logowania w kolejnych kolumnach, nie jedno na drugim.
test('CALLOUT_WINDOW_COLUMNS: okna logowania na zmianę w kolejnych kolumnach; bez ustawienia — bez zmian', () => {
  assert.deepEqual(loginWindowArgs(900, {}), []);
  assert.deepEqual(loginWindowArgs(900, { CALLOUT_WINDOW_COLUMNS: '1' }), []);
  const env = { CALLOUT_WINDOW_COLUMNS: '2' };
  const xs = [loginWindowArgs(900, env), loginWindowArgs(950, env), loginWindowArgs(900, env)];
  const first = xs[0]!;
  assert.equal(first[0], '--window-size=1280,900');
  const pos = xs.map((a) => Number(a[1]!.split('=')[1]!.split(',')[0]));
  assert.ok(pos[0] !== pos[1] && pos[0] === pos[2], `kolumny na zmianę, było: ${pos.join(', ')}`);
  assert.deepEqual(new Set(pos), new Set([0, 1280]));
  assert.equal(xs[1]![0], '--window-size=1280,950', 'wysokość okna danej strony zostaje');
  assert.deepEqual(loginWindowArgs(900, { CALLOUT_WINDOW_COLUMNS: '2', CALLOUT_WINDOW_WIDTH: '1000' })[0], '--window-size=1000,900');
});

// Kilka osób na serwerze: każda ma swój ekran (Xvnc :1, :2, :3), okno logowania otwiera się na ekranie osoby, która kliknęła.
test('ekrany osób: nagłówek x-soldesk-screen → DISPLAY tylko dla istniejącego ekranu 1–9', () => {
  const exists = (n: number) => n <= 3;
  assert.equal(screenDisplay('2', exists), ':2');
  assert.equal(screenDisplay(['3'], exists), ':3', 'powtórzony nagłówek — pierwszy');
  assert.equal(screenDisplay('4', exists), null, 'ekranu 4 nie ma — domyślny ekran procesu');
  for (const bad of [undefined, '', '0', '10', '1.5', 'x', ':1']) assert.equal(screenDisplay(bad, exists), null, String(bad));
  assert.deepEqual(availableScreens(exists), [1, 2, 3]);
  assert.deepEqual(availableScreens(() => false), [], 'Windows / brak ekranów — panel nie pokazuje wyboru');
});

// Ukryte okna kont w tle (GMGN) na Linuksie: openbox przesuwał je z „poza ekranem” na ekran 1 — idą na ekran bez podglądu.
test('CALLOUT_HIDDEN_DISPLAY: ukryte okna na osobnym ekranie, tylko gdy ustawiony i działa', () => {
  const x99 = (n: number) => n === 99;
  assert.equal(hiddenWindowDisplay({ CALLOUT_HIDDEN_DISPLAY: ':99' }, x99), ':99');
  assert.equal(hiddenWindowDisplay({ CALLOUT_HIDDEN_DISPLAY: ' :99 ' }, x99), ':99');
  assert.equal(hiddenWindowDisplay({ CALLOUT_HIDDEN_DISPLAY: ':98' }, x99), null, 'ekran nie działa — domyślny ekran procesu');
  for (const bad of [undefined, '', '99', ':x', ':1:2']) assert.equal(hiddenWindowDisplay({ CALLOUT_HIDDEN_DISPLAY: bad }, x99), null, String(bad));
  assert.deepEqual(availableScreens(x99), [], 'ekran ukrytych okien nie trafia do wyboru „Mój ekran”');
});
