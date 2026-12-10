import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { CALLOUT_TEMPLATE_MAX_COUNT, fillTemplate, pickRandom, splitTemplates } from '../../shared/calloutTemplates.ts';
import type { CalloutTemplate } from '../../shared/types.ts';
import { buildServer } from '../src/api/server.ts';
import { createApp, stopServices } from '../src/app.ts';

// Własne szablony calloutów: zapis, edycja, usuwanie i walidacja przez API.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-ct-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
const appP = buildServer(ctx);
after(async () => {
  await (await appP).close();
  await stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const headers = { 'x-requested-with': 'soldesk' };

test('szablony calloutów: dodanie, edycja, lista, usunięcie', async () => {
  const app = await appP;
  // nowa baza ma jeden szablon startowy — zwykły wpis, który da się usunąć
  const initial = (await app.inject({ method: 'GET', url: '/api/callout-templates' })).json<CalloutTemplate[]>();
  assert.deepEqual(
    initial.map((x) => x.name),
    ['Moja pozycja'],
  );
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/callout-templates/${initial[0]!.id}`, headers })).statusCode, 200);

  const created = await app.inject({ method: 'POST', url: '/api/callout-templates', headers, payload: { name: ' Po zakupie ', body: '{ticker} wchodzę' } });
  assert.equal(created.statusCode, 200);
  const t = created.json<CalloutTemplate>();
  assert.equal(t.name, 'Po zakupie');
  assert.equal(t.body, '{ticker} wchodzę');

  const updated = await app.inject({ method: 'PUT', url: `/api/callout-templates/${t.id}`, headers, payload: { name: 'Po zakupie', body: 'nowa treść' } });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json<CalloutTemplate>().body, 'nowa treść');

  const list = await app.inject({ method: 'GET', url: '/api/callout-templates' });
  assert.deepEqual(
    list.json<CalloutTemplate[]>().map((x) => x.body),
    ['nowa treść'],
  );

  // szablon bez nazwy (panel zapisuje samą treść)
  const noName = await app.inject({ method: 'POST', url: '/api/callout-templates', headers, payload: { body: 'sama treść' } });
  assert.equal(noName.statusCode, 200);
  assert.equal(noName.json<CalloutTemplate>().name, '');
  await app.inject({ method: 'DELETE', url: `/api/callout-templates/${noName.json<CalloutTemplate>().id}`, headers });

  const empty = await app.inject({ method: 'POST', url: '/api/callout-templates', headers, payload: { name: 'x', body: '   ' } });
  assert.equal(empty.statusCode, 400);
  const missing = await app.inject({ method: 'PUT', url: '/api/callout-templates/9999', headers, payload: { name: 'x', body: 'y' } });
  assert.equal(missing.statusCode, 404);
  // bez nagłówka CSRF zapis jest odrzucany
  const noCsrf = await app.inject({ method: 'POST', url: '/api/callout-templates', payload: { name: 'x', body: 'y' } });
  assert.equal(noCsrf.statusCode, 403);

  const del = await app.inject({ method: 'DELETE', url: `/api/callout-templates/${t.id}`, headers });
  assert.equal(del.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/callout-templates' })).json<CalloutTemplate[]>().length, 0);
});

test('szablony calloutów: dodawanie masowe pomija powtórki i pilnuje limitu', async () => {
  const app = await appP;
  const bulk = (bodies: string[]) => app.inject({ method: 'POST', url: '/api/callout-templates/bulk', headers, payload: { bodies } });
  const list = async () => (await app.inject({ method: 'GET', url: '/api/callout-templates' })).json<CalloutTemplate[]>();

  assert.deepEqual((await bulk(['pierwszy', ' drugi ', 'pierwszy'])).json(), { added: 2, skipped: 1 });
  assert.deepEqual((await bulk(['drugi', 'trzeci'])).json(), { added: 1, skipped: 1 });
  assert.deepEqual(
    (await list()).map((x) => x.body),
    ['trzeci', 'pierwszy', 'drugi'],
  );

  // jeden zły wpis albo paczka ponad limit = nic się nie zapisuje
  assert.equal((await bulk(['czwarty', '  '])).statusCode, 400);
  assert.equal((await bulk(Array.from({ length: CALLOUT_TEMPLATE_MAX_COUNT - 2 }, (_, i) => `n${i}`))).statusCode, 400);
  assert.equal((await list()).length, 3);
  const noCsrf = await app.inject({ method: 'POST', url: '/api/callout-templates/bulk', payload: { bodies: ['x'] } });
  assert.equal(noCsrf.statusCode, 403);
});

test('szablony calloutów: dzielenie wklejonej listy, {ticker} i losowanie', () => {
  assert.deepEqual(splitTemplates('a\r\n\r\n b \nc\n', 'lines'), ['a', 'b', 'c']);
  assert.deepEqual(splitTemplates('a\nb\n\n\nc\n---\nd', 'blocks'), ['a\nb', 'c', 'd']);
  assert.deepEqual(splitTemplates('---\na\n\n---\n\nb\n---', 'blocks'), ['a', 'b']);

  assert.equal(fillTemplate('{ticker} wchodzę', 'BAN'), '$BAN wchodzę');
  assert.equal(fillTemplate('{TICKER}', '$BAN'), '$BAN');
  assert.equal(fillTemplate('{ticker} wchodzę', null), null);
  assert.equal(fillTemplate('{ticker} now {pnl_pct}', 'BAN'), null);
  assert.equal(fillTemplate('bez pól', null), 'bez pól');

  assert.equal(pickRandom([], null), null);
  assert.equal(pickRandom(['a'], 'a'), 'a');
  assert.equal(pickRandom(['a', 'b'], 'a', () => 0), 'b');
  assert.equal(pickRandom(['a', 'b', 'c'], null, () => 0.99), 'c');
});

test('otwieranie calloutu na pump.fun: pusty tekst i brak nagłówka CSRF są odrzucane', async () => {
  const app = await appP;
  const empty = await app.inject({ method: 'POST', url: '/api/callout/open-pump', headers, payload: { text: '   ' } });
  assert.equal(empty.statusCode, 400);
  const noCsrf = await app.inject({ method: 'POST', url: '/api/callout/open-pump', payload: { text: '$BAN wchodzę' } });
  assert.notEqual(noCsrf.statusCode, 200);
});
