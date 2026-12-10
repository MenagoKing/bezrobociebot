import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserAlive } from '../src/services/pumpCalloutBrowser.ts';

test('browserAlive: działająca przeglądarka i otwarta karta', () => {
  assert.equal(browserAlive({ connected: true }, { isClosed: () => false }), true);
});

test('browserAlive: rozłączona przeglądarka albo zamknięta karta = martwa', () => {
  assert.equal(browserAlive({ connected: false }, { isClosed: () => false }), false);
  assert.equal(browserAlive({ connected: true }, { isClosed: () => true }), false);
  assert.equal(browserAlive(null, null), false);
});

import { confirmLogout } from '../src/services/pumpCalloutBrowser.ts';

test('confirmLogout: pierwsze wylogowanie w tle czeka, drugie z rzędu zdejmuje znacznik', () => {
  const first = confirmLogout(false, 'logged_out', true);
  assert.deepEqual(first, { hold: true, suspected: true });
  assert.deepEqual(confirmLogout(first.suspected, 'logged_out', true), { hold: false, suspected: false });
});

test('confirmLogout: zalogowanie po drodze kasuje podejrzenie; ręczne sprawdzenie działa od razu', () => {
  assert.deepEqual(confirmLogout(true, 'logged_in', true), { hold: false, suspected: false });
  assert.deepEqual(confirmLogout(false, 'logged_out', false), { hold: false, suspected: false });
});
