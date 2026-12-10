import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { GMGN_SITE, GmgnCalloutBrowser, GmgnCalloutManager } from '../src/services/gmgmCalloutBot.ts';
import { HIDDEN_WINDOW_MARKER, SiteCalloutBrowser } from '../src/services/siteCalloutBrowser.ts';
import { LOGGED_IN_MARKER, writeLoginMarker } from '../src/services/pumpCalloutBrowser.ts';

// Callout na atrapie strony tokena GMGN (localhost) w prawdziwym Chrome bez okna. Wymaga Chrome — bez niego pomijany.

function findChrome(): string | undefined {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env['PROGRAMFILES'] ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(process.env['LOCALAPPDATA'] ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((p) => p && fs.existsSync(p));
}
const chrome = findChrome();

/**
 * Atrapa strony tokena GMGN. Scenariusz w adresie: /sol/token/ok (callout pojawia się w panelu), /reject (pole zostaje
 * wypełnione), /loggedout (przycisk „Zaloguj się”), /popup (najpierw okienko „co nowego” z Next/Finish).
 * Pułapki: link „Callout” w menu (radar) i górne pole „Make a callout” z własnym przyciskiem „Callout” — bot ma użyć
 * przycisku obok „Instant trade” i dolnego pola panelu.
 */
const HEADER = (scenario: string) =>
  `<header><nav><a href="/callout-radar">Callout</a></nav><input placeholder="Search name, CA, wallet">${scenario === 'loggedout' ? '<button id="login"><span>Zaloguj się</span></button>' : '<button>Portfel</button>'}</header>`;
// lateheader: nagłówek renderuje się dopiero po 12 s (zimny start przeglądarki w tle); noheader: wcale (sesja 52)
const PAGE = (scenario: string) => `<!doctype html><html><head><title>GMGN (atrapa)</title></head><body style="margin:0;height:900px">
${scenario === 'lateheader' || scenario === 'noheader' ? '<div id="hdr"></div>' : HEADER(scenario)}
${scenario === 'popup' ? `<div class="pi-modal" id="tour"><p>BSC Bundle Buy is Live</p><button id="tourNext">Next</button></div>` : ''}
<div style="position:absolute;top:120px;right:20px" id="make">Make a callout
  <input placeholder="Add an update to your thesis"><button id="decoy">Callout</button></div>
<div style="position:absolute;top:300px;left:20px"><div><span>Instant trade</span></div><div><button id="toggle"><span>Callout</span></button></div></div>
<div id="panel" style="display:none;position:fixed;bottom:20px;left:20px;width:400px">
  <div id="feed"></div>
  ${
    scenario === 'glyph'
      ? // dokładnie jak na żywej stronie GMGN: textarea z aria-label, obok <button aria-label="Callout"> z ikoną z czcionki
        // ikon (znak z prywatnego zakresu Unicode w <svg><text>) — przez ten znak przycisk „miał tekst”
        '<div style="display:flex;align-items:flex-end;gap:8px;width:220px"><div style="flex:1"><textarea id="upd" rows="1" aria-label="Add an update to your thesis" style="width:150px;height:28px"></textarea></div>' +
        '<button id="send" aria-label="Callout" style="width:28px;height:24px"><svg viewBox="0 0 16 16" width="12" height="12"><text x="0" y="16"></text></svg></button></div>' +
        '<div><button>Manifesto</button></div>'
      : scenario === 'lateicon'
      ? // jak na zrzucie: zielona strzałka pojawia się dopiero po wpisaniu tekstu, w ramce edytora POD polem, po prawej
        '<div id="composer" style="position:relative;width:380px;height:90px"><input id="upd" style="width:360px" placeholder="Add an update to yo..ur thesis">' +
        '<div style="margin-top:8px"><span>Manifesto</span> <span>11/3000 Now: $0.00</span></div>' +
        '<button id="send" style="display:none;position:absolute;right:6px;top:34px;width:24px;height:24px"><svg width="14" height="14"></svg></button></div>'
      : scenario === 'insideicon'
      ? // jak w prawdziwym GMGN: zielona strzałka to div z ikoną (nie <button>) w środku ramki pola, po prawej
        '<div style="position:relative;width:380px"><input id="upd" style="width:360px;padding-right:40px" placeholder="Add an update to yo..ur thesis">' +
        '<div id="send" style="position:absolute;right:24px;top:2px;width:20px;height:20px;cursor:pointer"><svg width="16" height="16"><path d="M0 0L16 8L0 16Z"></path></svg></div></div>' +
        '<div><span>Manifesto</span> <span>Now: $0.00</span></div>'
      : '<div><input id="upd" placeholder="Add an update to yo..ur thesis"><button id="send"><svg width="10" height="10"></svg></button></div>'
  }
</div>
<script>
  const scenario = ${JSON.stringify(scenario)};
  if (scenario === 'lateheader') setTimeout(() => { document.getElementById('hdr').outerHTML = ${JSON.stringify(HEADER('ok'))}; }, 12000);
  const tour = document.getElementById('tour');
  if (tour) { let step = 0; document.getElementById('tourNext').onclick = (e) => { step++; if (step === 1) e.target.textContent = 'Finish'; else tour.remove(); }; }
  const login = document.getElementById('login');
  if (login) login.onclick = () => { document.title = 'LOGIN_OPENED'; };
  document.getElementById('decoy').onclick = () => { document.title = 'DECOY'; };
  document.getElementById('toggle').onclick = () => { const p = document.getElementById('panel'); p.style.display = p.style.display === 'none' ? 'block' : 'none'; };
  // strzałka pokazuje się dopiero po wpisaniu tekstu (z opóźnieniem, jak w React)
  if (scenario === 'lateicon') document.getElementById('upd').addEventListener('input', () => setTimeout(() => { document.getElementById('send').style.display = 'block'; }, 700));
  document.getElementById('send').onclick = () => {
    if (scenario === 'reject') return;
    const f = document.getElementById('upd');
    const item = document.createElement('div');
    item.textContent = f.value;
    f.value = '';
    setTimeout(() => document.getElementById('feed').appendChild(item), 200);
  };
</script></body></html>`;

let server: http.Server;
let baseUrl = '';
let profileDir = '';
let gmgn: GmgnCalloutBrowser;
let cloudflareNext = false;

before(async () => {
  if (!chrome) return;
  process.env.CHROME_PATH ??= chrome;
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // „Cloudflare dla przeglądarki bez okna”: strona weryfikacji przy następnym wejściu na stronę główną
    if (cloudflareNext && !(req.url ?? '').startsWith('/sol/token/')) {
      cloudflareNext = false;
      res.end('<!doctype html><html><head><title>Just a moment...</title></head><body><div id="challenge-running">Checking your browser</div></body></html>');
      return;
    }
    const scenario = (req.url ?? '').match(/^\/sol\/token\/([a-z]+)/)?.[1] ?? 'ok';
    res.end(PAGE(scenario));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-gmgn-'));
  gmgn = new GmgnCalloutBrowser(profileDir, { baseUrl, headless: true, confirmMs: 2500 });
});

after(async () => {
  if (!chrome) return;
  await gmgn.close();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(profileDir, { recursive: true, force: true });
});

const TEXT = 'Testowy callout GMGN — $TEST leci';
const run = (scenario: string) => gmgn.publish({ tokenAddress: scenario, chain: 'sol', text: TEXT });
const title = () => (gmgn as unknown as { page: { title: () => Promise<string> } }).page.title();

test('gmgn: klika Callout obok Instant trade, wpisuje w dolne pole i potwierdza po pojawieniu się tekstu', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('ok');
  assert.equal(r.status, 'ready', r.message);
  assert.notEqual(await title(), 'DECOY', 'nie kliknął przycisku z górnego pola „Make a callout”');
});

test('gmgn: przycisk wysyłania jak na żywej stronie (aria-label Callout, ikona z czcionki ikon) → klika go i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('glyph');
  assert.equal(r.status, 'ready', r.message);
});

test('gmgn: strzałka pojawia się dopiero po wpisaniu tekstu, pod polem → czeka na nią i klika', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('lateicon');
  assert.equal(r.status, 'ready', r.message);
});

test('gmgn: strzałka wysyłania to ikona (div) w środku ramki pola → klika ją i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('insideicon');
  assert.equal(r.status, 'ready', r.message);
});

test('gmgn: pole dalej wypełnione po wysłaniu → nie zgłaszamy sukcesu', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('reject');
  assert.equal(r.status, 'partial', r.message);
});

test('gmgn: okienko „co nowego” zostaje zamknięte przed calloutem', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('popup');
  assert.equal(r.status, 'ready', r.message);
});

test('gmgn: bez logowania otwiera logowanie GMGN w oknie i niczego nie publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('loggedout');
  assert.equal(r.status, 'login_required', r.message);
  assert.equal(await title(), 'LOGIN_OPENED');
  // cykliczny poll tylko czyta stan
  const s = await gmgn.loginStatusIfOpen();
  assert.equal(s.state, 'logged_out');
});

test('gmgn: wylogowane konto w tle → nie klika logowania; „Zaloguj GMGN” otwiera okno, a po zalogowaniu wraca w tło', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-gmgn-bg-'));
  writeLoginMarker(dir, true); // konto zalogowane wcześniej ręcznie
  const b = new GmgnCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2500 });
  try {
    assert.equal(b.browserMode, 'background');
    const r = await b.publish({ tokenAddress: 'loggedout', chain: 'sol', text: TEXT });
    assert.equal(r.status, 'login_required', r.message);
    assert.match(r.message, /kolumnie GMGN/);
    const page = (b as unknown as { page: { title: () => Promise<string> } }).page;
    assert.notEqual(await page.title(), 'LOGIN_OPENED', 'w tle nie klika „Zaloguj się”');
    assert.ok(!fs.existsSync(path.join(dir, LOGGED_IN_MARKER)), 'wylogowanie zdejmuje znacznik');

    // „Zaloguj GMGN”: konto w tle nie jest zalogowane → okno do ręcznego logowania → zalogowane → znowu w tle
    const s = await b.checkLogin();
    assert.equal(s.state, 'logged_in', s.message);
    assert.equal(s.background, true);
    assert.equal(b.browserMode, 'background');
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gmgn: callout w tle nie doszedł do końca → okno tego konta zostaje otwarte do dokończenia, po zamknięciu wraca w tło', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-gmgn-manual-'));
  writeLoginMarker(dir, true);
  const b = new GmgnCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
  try {
    const r = await b.publish({ tokenAddress: 'reject', chain: 'sol', text: TEXT });
    assert.equal(r.status, 'partial', r.message);
    assert.match(r.message, /Otworzyłem okno Chrome/);
    assert.equal(b.browserMode, 'window', 'okno do ręcznego dokończenia');
    const s = await b.loginStatusIfOpen(); // poll nie zamyka okna, w którym użytkownik dokańcza callout
    assert.equal(s.state, 'logged_in', s.message);
    assert.equal(b.browserMode, 'window');

    // użytkownik zamyka okno → następny poll uruchamia konto znowu w tle
    const inner = (b as unknown as { browser: { close: () => Promise<void> } }).browser;
    await inner.close();
    await new Promise((res) => setTimeout(res, 300));
    const s2 = await b.loginStatusIfOpen();
    assert.equal(s2.state, 'logged_in', s2.message);
    assert.equal(s2.background, true);
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gmgn: każdy portfel ma osobny profil Chrome; zły adres jest odrzucany', { skip: !chrome && 'brak Chrome' }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-gmgn-mgr-'));
  const mgr = new GmgnCalloutManager(dataDir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
  const a = 'A'.repeat(32);
  const c = 'C'.repeat(32);
  try {
    assert.throws(() => mgr.checkLogin('../../etc'), /Nieprawidłowy adres/);
    const s = await mgr.checkLogin(a); // atrapa: strona główna = zalogowany → konto A przechodzi w tło
    assert.equal(s.state, 'logged_in', s.message);
    assert.ok(fs.existsSync(path.join(dataDir, 'gmgn-chrome', a, '.soldesk-logged-in')));
    assert.ok(!fs.existsSync(path.join(dataDir, 'gmgn-chrome', c)), 'konto C nie zostało ruszone');
    const all = await mgr.getAllStatuses([a, c]);
    assert.equal(all[0]!.status.state, 'logged_in');
    assert.equal(all[1]!.status.state, 'closed');
  } finally {
    await mgr.closeAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('strona bez preferencji okna: Cloudflare dla przeglądarki bez okna → konto przechodzi na ukryte okno (zapamiętane)', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-gmgn-cf-'));
  writeLoginMarker(dir, true); // konto zalogowane wcześniej ręcznie → start w tle
  // strona jak GMGN, ale bez „od razu ukryte okno” — sprawdzamy samo przełączenie po Cloudflare
  const site = { ...GMGN_SITE, preferHiddenWindow: false };
  const b = new SiteCalloutBrowser(site, dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
  try {
    assert.equal(b.usesHiddenWindow, false);
    cloudflareNext = true;
    const s = await b.loginStatusIfOpen();
    assert.equal(s.state, 'logged_in', s.message);
    assert.equal(s.background, true);
    assert.equal(b.usesHiddenWindow, true, 'po Cloudflare konto używa ukrytego okna');
    assert.match(s.message, /ukrytym oknie/);
    assert.ok(fs.existsSync(path.join(dir, HIDDEN_WINDOW_MARKER)), 'wybór zapamiętany w profilu');
    await b.close();

    const again = new SiteCalloutBrowser(site, dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
    assert.equal(again.usesHiddenWindow, true, 'po restarcie od razu ukryte okno');
    await again.close();
  } finally {
    cloudflareNext = false;
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gmgn: na Windowsie konto w tle od razu w ukrytym oknie (bez Chrome bez okna, który dostaje Cloudflare)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-gmgn-hidden-'));
  try {
    const b = new GmgnCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true });
    assert.equal(b.usesHiddenWindow, process.platform === 'win32');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gmgn: strona tokena renderuje nagłówek dopiero po 12 s (zimny start w tle) → czeka i publikuje (sesja 52)', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('lateheader');
  assert.equal(r.status, 'ready', r.message);
});

test('gmgn: stanu logowania nie da się ustalić, ale konto było zalogowane → publikuje mimo to', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-gmgn-unknown-'));
  writeLoginMarker(dir, true);
  const b = new GmgnCalloutBrowser(dir, { baseUrl, headless: true, confirmMs: 2500 });
  try {
    const r = await b.publish({ tokenAddress: 'noheader', chain: 'sol', text: TEXT });
    assert.equal(r.status, 'ready', r.message);
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gmgn: konto bez wcześniejszego logowania i bez sygnałów na stronie → nie publikuje, zapisuje zrzut', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-gmgn-unknown2-'));
  const b = new GmgnCalloutBrowser(dir, { baseUrl, headless: true, confirmMs: 2500 });
  try {
    const r = await b.publish({ tokenAddress: 'noheader', chain: 'sol', text: TEXT });
    assert.equal(r.status, 'login_required', r.message);
    assert.match(r.message, /zrzut: callout-debug\/.*gmgn/);
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
