import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { FomoCalloutBrowser, FomoCalloutManager, parseUsd, resolveFomoToken, type FomoChain } from '../src/services/fomoCalloutBot.ts';
import { ALWAYS_ON, firstCheckAt, LOGGED_IN_MARKER, nextCheckDelay, ON_DEMAND, readLoginMarker, writeLoginMarker, type BrowserLifecycle } from '../src/services/pumpCalloutBrowser.ts';

// Thesis (callout) na atrapie strony tokena fomo.family (localhost) w prawdziwym Chrome bez okna. Na fomo Thesis da się
// napisać tylko mając pozycję, więc bot najpierw kupuje (min. $2), jeśli konto jej nie ma. Wymaga Chrome.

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

// loginmodal: otwarte okienko logowania (Privy) — przycisku „Login” nie widać, a salda jeszcze nie ma
const HEADER = (scenario: string) => `<header><a href="/">fomo</a> <input placeholder="Search for tokens, perps or traders...">
${
  scenario === 'loggedout'
    ? '<button id="login">Login</button>'
    : scenario === 'loginmodal'
      ? '<div role="dialog"><h2>Log in or sign up</h2><input placeholder="your@email.com"><button>Continue with Google</button></div>'
      : '<span>$1,20</span> <button>cash</button> <button>Deposit more</button>'
}</header>`;

/**
 * Atrapa strony tokena fomo (/tokens/solana/<scenariusz>), jak na zrzucie: panel Buy (zakładki Buy/Sell, „Enter amount”,
 * „$X Max”, „Buy ZCAT”), po zakupie karta pozycji („Invested”, „Avg entry”) i pole Thesis („Visible to everyone”, „Post”).
 * Scenariusze: holding (pozycja już jest), nopos (brak pozycji → zakup), dialog (zakup z okienkiem potwierdzenia),
 * poor (za mało środków: $1.19 Max), stuck (zakup nic nie daje), reject (Post nic nie robi), loggedout.
 */
const TOKEN_PAGE = (scenario: string) => `<!doctype html><html><head><title>ZCAT | fomo (atrapa)</title></head><body data-buys="0" style="margin:0;height:900px">
${HEADER(scenario)}
<main>
  <h1>ZCAT</h1>
  <div id="buy-panel">
    <div><button id="tab-buy">Buy</button><button id="tab-sell">Sell</button></div>
    <div id="sell-panel" style="display:none">
      <div><span>$0</span><input id="sell-amount" placeholder="Enter amount"></div>
      <div><button>10%</button><button>25%</button><button>50%</button><button id="pct100">100%</button></div>
      <button id="sellbtn">Sell ZCAT</button>
    </div>
    <div><span>$0</span><input id="amount" placeholder="Enter amount"></div>
    <div><button>$10</button><button>$100</button><button>$500</button><button>$1000</button></div>
    <div><span>${scenario === 'poor' ? '$1.19' : '$5.00'}</span> <a>Max</a></div>
    <button id="buy"${scenario === 'risk' ? ' disabled' : ''}>Buy ZCAT</button>
    ${
      scenario === 'risk'
        ? // jak na zrzucie z sesji 53: cały blok ostrzeżenia to przycisk — kwadrat do zaznaczenia po lewej, strzałka po prawej;
          // „Buy” odblokowuje się tylko po zaznaczeniu kwadratu, strzałka jedynie rozwija listę problemów
          '<button id="risk" type="button" style="display:flex;align-items:flex-start;gap:8px;width:300px;padding:8px">' +
          '<span id="box" style="display:inline-block;width:14px;height:14px;border:1px solid #f60;flex:none"></span>' +
          '<span><b>Warning: 3 issues</b><br><span>I understand the risks of trading this token.</span></span>' +
          '<span id="chev" style="display:inline-block;width:12px;height:12px;margin-left:auto;flex:none">v</span></button>'
        : ''
    }
  </div>
  <div id="position"></div>
  <div id="theses"><div>Bought some more Anonymous Cat</div></div>
</main>
<script>
  const scenario = ${JSON.stringify(scenario)};
  const login = document.getElementById('login');
  if (login) login.onclick = () => { document.title = 'LOGIN_OPENED'; };
  // insufficient: po wpisaniu kwoty fomo zamienia „Buy ZCAT” na nieaktywne „Insufficient balance” (sesja 54)
  if (scenario === 'insufficient') document.getElementById('amount').addEventListener('input', () => { const b = document.getElementById('buy'); b.textContent = 'Insufficient balance'; b.disabled = true; });
  // walletfail: przy pierwszym wczytaniu portfel konta się nie łączy — „Buy” nieaktywny, komunikat jak na zrzucie
  if (document.body.dataset.walletfail === '1') {
    document.getElementById('buy').disabled = true;
    const w = document.createElement('p');
    w.textContent = 'Wallet connection failed. Refresh the page to try again.';
    document.getElementById('buy-panel').appendChild(w);
  }
  const box = document.getElementById('box');
  if (box) {
    box.onclick = () => { box.dataset.checked = box.dataset.checked ? '' : '1'; document.getElementById('buy').disabled = !box.dataset.checked; };
    document.getElementById('chev').onclick = (e) => { e.stopPropagation(); document.body.dataset.expanded = '1'; };
  }
  function openPosition() {
    document.getElementById('position').innerHTML =
      '<div><span>$1,83</span> <span>Invested</span> <span>$1.90</span> <span>Avg entry</span> <span>$23.6M MC</span></div>' +
      '<div id="composer"><div><span>BoredUrbanMouse</span> <span>Thesis</span></div>' +
      '<textarea id="thesis"></textarea>' +
      '<div><span>Visible to everyone</span> <span>1/3000</span> <button id="post">Post</button></div></div>';
    document.getElementById('post').onclick = () => {
      if (scenario === 'reject') return;
      if (scenario === 'posting') {
        // jak na zrzucie z sesji 54: fomo pokazuje „Posting” + „Cancel” i wysyła kilka sekund, pole dalej wypełnione
        const f = document.getElementById('thesis');
        const bar = document.createElement('div');
        bar.innerHTML = '<button id="cancelpost">Cancel</button><button>Posting</button>';
        document.getElementById('composer').appendChild(bar);
        setTimeout(() => {
          const item = document.createElement('div');
          item.textContent = f.value;
          f.value = '';
          bar.remove();
          document.getElementById('theses').appendChild(item);
        }, 4500);
        return;
      }
      const f = document.getElementById('thesis');
      const item = document.createElement('div');
      item.textContent = f.value;
      f.value = '';
      setTimeout(() => document.getElementById('theses').appendChild(item), 200);
    };
  }
  if (scenario === 'holding' || scenario === 'reject') openPosition();
  // konto ma już pozycję i jeden Thesis: pole wpisu schowane, pod wpisem „Add thesis” (jak po pierwszej publikacji)
  if (scenario === 'posted') {
    document.getElementById('position').innerHTML =
      '<div><span>Invested</span> <span>$1.90</span> <span>Avg entry</span> <span>$22.6M MC</span></div>' +
      '<div id="card"><span>FunnyFineYak</span> <span>Thesis</span> <span>2m</span><p>PUMP RIGHT NOW</p>' +
      '<button id="add"><svg width="10" height="10"></svg> Add thesis</button></div>';
    document.getElementById('add').onclick = () => { document.body.dataset.added = '1'; openPosition(); };
  }
  // zakładka Sell jak na zrzucie z 10.12: 10/25/50/100%, „Sell ZCAT”; sprzedaż chowa kartę pozycji i dodaje do cash
  document.getElementById('tab-sell').onclick = () => { document.getElementById('sell-panel').style.display = ''; document.body.dataset.selltab = '1'; };
  document.getElementById('tab-buy').onclick = () => { document.getElementById('sell-panel').style.display = 'none'; document.body.dataset.selltab = ''; };
  document.getElementById('pct100').onclick = () => { document.body.dataset.pct = '100'; document.getElementById('sell-amount').value = '1.83'; };
  document.getElementById('sellbtn').onclick = () => {
    document.body.dataset.sells = String(Number(document.body.dataset.sells || 0) + 1);
    if (scenario === 'sellstuck' || document.body.dataset.pct !== '100') return;
    setTimeout(() => {
      document.getElementById('position').innerHTML = '';
      const cash = [...document.querySelectorAll('span')].find((s) => /^\\$1,20$/.test(s.textContent));
      if (cash) cash.textContent = '$3,05';
    }, 300);
  };
  document.getElementById('buy').onclick = () => {
    document.body.dataset.buys = String(Number(document.body.dataset.buys) + 1);
    document.body.dataset.amount = document.getElementById('amount').value;
    if (scenario === 'stuck') return;
    if (Number(document.getElementById('amount').value) < 2) return;
    if (scenario === 'dialog') {
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.innerHTML = '<p>Buy $2 of ZCAT?</p><button id="cancel">Cancel</button><button id="confirm">Confirm</button>';
      document.body.appendChild(d);
      document.getElementById('confirm').onclick = () => { d.remove(); setTimeout(openPosition, 300); };
      return;
    }
    setTimeout(openPosition, 400);
  };
</script></body></html>`;

const HOME = `<!doctype html><html><head><title>fomo (atrapa)</title></head><body>${HEADER('home')}<main>Discover</main></body></html>`;

let server: http.Server;
let walletFailLoads = 0;
let baseUrl = '';
let profileDir = '';
let fomo: FomoCalloutBrowser;

before(async () => {
  if (!chrome) return;
  process.env.CHROME_PATH ??= chrome;
  server = http.createServer((req, res) => {
    // /tokens/<sieć>/<scenariusz>; sieć trafia na stronę (data-chain), żeby test sprawdził, pod jaki adres wszedł bot
    const m = (req.url ?? '').match(/^\/tokens\/([a-z]+)\/([a-z]+)/);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // walletfail: tylko pierwsze wczytanie strony ma zepsuty portfel (po odświeżeniu działa)
    const failNow = m?.[2] === 'walletfail' && (walletFailLoads++ === 0);
    const page = m ? TOKEN_PAGE(m[2]!).replace('data-buys="0"', `data-buys="0" data-chain="${m[1]}"${failNow ? ' data-walletfail="1"' : ''}`) : HOME;
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fomo-'));
  fomo = new FomoCalloutBrowser(profileDir, { baseUrl, headless: true, confirmMs: 2500 });
});

after(async () => {
  if (!chrome) return;
  await fomo.close();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(profileDir, { recursive: true, force: true });
});

const TEXT = 'Testowy thesis FOMO — $ZCAT leci';
const run = (scenario: string, buyUsd = 2, chain: FomoChain = 'solana') => fomo.publish({ tokenAddress: scenario, chain, text: TEXT, buyUsd });
type PageLike = { title: () => Promise<string>; evaluate: <T>(fn: () => T) => Promise<T>; url: () => string };
const pageOf = (b: FomoCalloutBrowser) => (b as unknown as { page: PageLike }).page;
const buys = async (b: FomoCalloutBrowser = fomo) => Number(await pageOf(b).evaluate(() => (globalThis as any).document.body.dataset.buys));

test('parseUsd: przecinek dziesiętny, kropka i tysiące', () => {
  assert.equal(parseUsd('$1,20'), 1.2);
  assert.equal(parseUsd('$1.19'), 1.19);
  assert.equal(parseUsd('$1,200.50'), 1200.5);
  assert.equal(parseUsd('$2'), 2);
  assert.equal(parseUsd('—'), null);
});

test('resolveFomoToken: sieć z adresu, z linku fomo albo z panelu (BNB Chain to „bnb”)', () => {
  const sol = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const evm = '0xbeea1d618e533a387d941f58a7d4c9b7bd377777';
  assert.deepEqual(resolveFomoToken(sol), { tokenAddress: sol, chain: 'solana' });
  assert.deepEqual(resolveFomoToken(`https://fomo.family/tokens/solana/${sol}`), { tokenAddress: sol, chain: 'solana' });
  assert.deepEqual(resolveFomoToken(evm), { tokenAddress: evm, chain: 'bnb' }, 'adres 0x bez wskazania sieci → BNB Chain');
  assert.deepEqual(resolveFomoToken(evm, 'base'), { tokenAddress: evm, chain: 'base' });
  assert.deepEqual(resolveFomoToken(`https://fomo.family/tokens/ethereum/${evm}`, 'bnb'), { tokenAddress: evm, chain: 'ethereum' }, 'sieć z linku fomo ma pierwszeństwo');
  assert.throws(() => resolveFomoToken('to nie adres'), /adres tokena/);
});

test('fomo: token z BNB Chain → bot wchodzi na /tokens/bnb/… i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('holding', 2, 'bnb');
  assert.equal(r.status, 'ready', r.message);
  assert.equal(await pageOf(fomo).evaluate(() => (globalThis as any).document.body.dataset.chain), 'bnb');
});

test('fomo: konto ma już pozycję → nie kupuje, od razu publikuje Thesis', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('holding');
  assert.equal(r.status, 'ready', r.message);
  assert.equal(await buys(), 0, 'bez zakupu');
  assert.doesNotMatch(r.message, /Kupiłem/);
});

test('fomo: brak pozycji → kupuje za $2 (jeden raz), potem publikuje Thesis', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('nopos');
  assert.equal(r.status, 'ready', r.message);
  assert.equal(await buys(), 1);
  assert.equal(await pageOf(fomo).evaluate(() => (globalThis as any).document.body.dataset.amount), '2');
  assert.match(r.message, /Kupiłem pozycję za \$2\.00/);
});

test('fomo: zakup z okienkiem potwierdzenia → potwierdza i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('dialog');
  assert.equal(r.status, 'ready', r.message);
  assert.equal(await buys(), 1);
});

test('fomo: za mało środków ($1.19 Max) → no_funds, niczego nie kupuje', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('poor');
  assert.equal(r.status, 'no_funds', r.message);
  assert.match(r.message, /\$1\.19/);
  assert.equal(await buys(), 0);
});

test('fomo: kliknięcie Buy nie dało pozycji → partial, zakup NIE jest powtarzany', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('stuck');
  assert.equal(r.status, 'partial', r.message);
  assert.match(r.message, /Nie kupuję drugi raz/);
  assert.equal(await buys(), 1, 'dokładnie jedno kliknięcie Buy');
});

test('fomo: konto ma już Thesis w tym tokenie → klika „Add thesis” i publikuje kolejny, bez zakupu', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('posted');
  assert.equal(r.status, 'ready', r.message);
  assert.equal(await pageOf(fomo).evaluate(() => (globalThis as any).document.body.dataset.added), '1', 'kliknął „Add thesis”');
  assert.equal(await buys(), 0);
});

test('fomo: Post nic nie zrobił (pole dalej wypełnione) → partial', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('reject');
  assert.equal(r.status, 'partial', r.message);
  assert.equal(await buys(), 0);
});

test('fomo: bez logowania otwiera logowanie w oknie i niczego nie kupuje', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('loggedout');
  assert.equal(r.status, 'login_required', r.message);
  assert.equal(await pageOf(fomo).title(), 'LOGIN_OPENED');
  assert.equal(await buys(), 0);
});

test('fomo: okienko logowania zasłania „Login” → konto NIE jest „zalogowane”, okno logowania zostaje otwarte', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fomo-modal-'));
  const b = new FomoCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
  try {
    const page = await (b as unknown as { ensureBrowser: (w: 'window') => Promise<{ goto: (u: string) => Promise<unknown> }> }).ensureBrowser('window');
    await page.goto(baseUrl + '/tokens/solana/loginmodal');
    const s = await b.loginStatusIfOpen();
    assert.notEqual(s.state, 'logged_in', s.message);
    assert.equal(b.browserMode, 'window', 'okno logowania nie przechodzi w tło');
    assert.ok(!fs.existsSync(path.join(dir, LOGGED_IN_MARKER)));
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fomo: konto w tle czeka na about:blank, poll go nie budzi, publikacja wraca na stronę i działa szybko', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fomo-park-'));
  writeLoginMarker(dir, true);
  const b = new FomoCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
  const url = () => (b as unknown as { page: { url: () => string } }).page.url();
  try {
    const s = await b.loginStatusIfOpen(); // start w tle
    assert.equal(s.state, 'logged_in', s.message);
    assert.equal(url(), 'about:blank', 'po sprawdzeniu konto w tle na pustej stronie');
    const t0 = Date.now();
    assert.equal((await b.loginStatusIfOpen()).state, 'logged_in');
    assert.ok(Date.now() - t0 < 200, 'kolejny poll z ostatniego stanu, bez wczytywania strony');
    const t1 = Date.now();
    const r = await b.publish({ tokenAddress: 'holding', chain: 'solana', text: TEXT, buyUsd: 2 });
    assert.equal(r.status, 'ready', r.message);
    assert.ok(Date.now() - t1 < 60_000, `publikacja w normalnym czasie (${Date.now() - t1} ms)`);
    assert.equal(url(), 'about:blank', 'po publikacji znowu pusta strona');
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fomo: w tle zakup nie dał pozycji → okno konta na stronie tokena, bez drugiego zakupu', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fomo-manual-'));
  writeLoginMarker(dir, true);
  const b = new FomoCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
  try {
    assert.equal(b.browserMode, 'background');
    const r = await b.publish({ tokenAddress: 'stuck', chain: 'solana', text: TEXT, buyUsd: 2 });
    assert.equal(r.status, 'partial', r.message);
    assert.match(r.message, /Otworzyłem okno Chrome/);
    assert.equal(b.browserMode, 'window');
    assert.match(pageOf(b).url(), /\/tokens\/solana\/stuck$/);
    assert.equal(await buys(b), 0, 'okno do dokończenia tylko wczytuje stronę — nic nie klika');
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fomo: osobny profil na portfel; po zalogowaniu konto w tle z saldem z nagłówka', { skip: !chrome && 'brak Chrome' }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fomo-mgr-'));
  const mgr = new FomoCalloutManager(dataDir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
  const a = 'F'.repeat(32);
  try {
    assert.throws(() => mgr.checkLogin('..\\..\\x'), /Nieprawidłowy adres/);
    const s = await mgr.checkLogin(a);
    assert.equal(s.state, 'logged_in', s.message);
    assert.equal(s.background, true);
    assert.equal(s.cashUsd, 1.2);
    assert.ok(fs.existsSync(path.join(dataDir, 'fomo-chrome', a, LOGGED_IN_MARKER)));
  } finally {
    await mgr.closeAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
//  Tryb „na żądanie”: Chrome konta tylko na czas pracy, potem zamknięty (RAM zależy od kont pracujących naraz)
// ---------------------------------------------------------------------------
test('terminy sprawdzeń: zalogowane rzadko, inny stan szybko ponownie; po restarcie rozłożone w czasie', () => {
  for (let i = 0; i < 50; i++) {
    const ok = nextCheckDelay(ON_DEMAND, 'logged_in');
    assert.ok(ok >= ON_DEMAND.recheckMs && ok <= ON_DEMAND.recheckMs + ON_DEMAND.recheckJitterMs);
    const retry = nextCheckDelay(ON_DEMAND, 'unknown');
    assert.ok(retry >= 120_000 && retry <= 150_000);
    // dawny tryb: ten sam termin dla każdego stanu (jak przed zmianą)
    assert.ok(nextCheckDelay(ALWAYS_ON, 'unknown') <= ALWAYS_ON.recheckMs + ALWAYS_ON.recheckJitterMs);
  }
  const now = 1_000_000_000;
  const fresh = firstCheckAt(ON_DEMAND, now - 60_000, now);
  assert.ok(fresh >= now - 60_000 + ON_DEMAND.recheckMs, 'świeżo potwierdzone konto: sprawdzenie dopiero za ~45 min');
  const stale = firstCheckAt(ON_DEMAND, now - 24 * 3600_000, now);
  assert.ok(stale >= now && stale <= now + 10 * 60_000, 'dawno niesprawdzane: w ciągu 10 min, nie wszystkie naraz');
});

const quick: BrowserLifecycle = { idleCloseMs: 1500, recheckMs: 60_000, recheckJitterMs: 0, trustMarker: true };
const hasChrome = (b: FomoCalloutBrowser) => !!(b as unknown as { browser: unknown }).browser;

test('na żądanie: po restarcie „zalogowane” z profilu bez startu Chrome; po pracy Chrome sam się zamyka, stan zostaje', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fomo-ondemand-'));
  writeLoginMarker(dir, true);
  const b = new FomoCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000, lifecycle: quick });
  try {
    const t0 = Date.now();
    const s = await b.loginStatusIfOpen();
    assert.equal(s.state, 'logged_in', s.message);
    assert.ok(Date.now() - t0 < 200, 'bez uruchamiania Chrome');
    assert.equal(hasChrome(b), false, 'Chrome nie działa');
    assert.match(s.message, /oszczędza RAM/);

    // termin sprawdzenia minął → prawdziwe sprawdzenie (start Chrome), potem zamknięcie po bezczynności
    (b as unknown as { nextCheckAt: number }).nextCheckAt = 0;
    const checked = await b.loginStatusIfOpen();
    assert.equal(checked.state, 'logged_in', checked.message);
    assert.equal(checked.cashUsd, 1.2, 'prawdziwe sprawdzenie odczytało saldo');
    assert.equal(hasChrome(b), true);
    for (const end = Date.now() + 8000; hasChrome(b) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
    assert.equal(hasChrome(b), false, 'Chrome zamknięty po bezczynności');
    const after = await b.loginStatusIfOpen();
    assert.equal(after.state, 'logged_in', 'stan z ostatniego sprawdzenia');
    assert.equal(hasChrome(b), false, 'poll nie budzi zamkniętego konta przed terminem');

    // callout uruchamia Chrome od nowa i działa; potem znowu zamknięcie
    const r = await b.publish({ tokenAddress: 'holding', chain: 'solana', text: TEXT, buyUsd: 2 });
    assert.equal(r.status, 'ready', r.message);
    assert.ok(readLoginMarker(dir), 'znacznik zalogowania odświeżony');
    for (const end = Date.now() + 8000; hasChrome(b) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
    assert.equal(hasChrome(b), false);
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('na żądanie: akcja w chwili zamykania Chrome czeka na zwolnienie profilu (bez „profil w użyciu”)', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fomo-race-'));
  writeLoginMarker(dir, true);
  const b = new FomoCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000, lifecycle: { ...quick, idleCloseMs: 300 } });
  try {
    (b as unknown as { nextCheckAt: number }).nextCheckAt = 0;
    assert.equal((await b.loginStatusIfOpen()).state, 'logged_in');
    // czekamy, aż zacznie się zamykanie po bezczynności, i od razu wołamy jawną akcję na tym samym profilu
    for (const end = Date.now() + 5000; hasChrome(b) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
    const s = await b.checkLogin();
    assert.equal(s.state, 'logged_in', s.message);
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('na żądanie: wylogowane konto w tle nie uruchamia Chrome przy każdym pollu', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fomo-out-'));
  writeLoginMarker(dir, true);
  const b = new FomoCalloutBrowser(dir, { baseUrl: baseUrl + '/tokens/solana/loggedout', headless: false, windowHeadless: true, confirmMs: 2000, lifecycle: quick });
  try {
    (b as unknown as { nextCheckAt: number }).nextCheckAt = 0;
    const s = await b.loginStatusIfOpen();
    assert.equal(s.state, 'logged_out', s.message);
    assert.equal(fs.existsSync(path.join(dir, LOGGED_IN_MARKER)), false, 'wylogowanie zdejmuje znacznik');
    await b.close();
    (b as unknown as { nextCheckAt: number }).nextCheckAt = 0;
    const again = await b.loginStatusIfOpen();
    assert.equal(again.state, 'logged_out', 'ostatni stan, bez ponownego startu');
    assert.equal(hasChrome(b), false, 'wylogowane konto czeka na „Zaloguj” — bez Chrome');
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fomo: „Warning: 3 issues — I understand the risks” blokuje Buy → zaznacza kwadrat (nie strzałkę), kupuje i publikuje (sesja 53)', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('risk');
  assert.equal(r.status, 'ready', r.message);
  assert.equal(await buys(), 1, 'jeden zakup');
  assert.equal(await pageOf(fomo).evaluate(() => (globalThis as any).document.body.dataset.expanded ?? ''), '', 'strzałka rozwijania nie była klikana');
});

// ---------------------------------------------------------------------------
//  Sesja 54 (zrzuty z data/callout-debug)
// ---------------------------------------------------------------------------
test('fomo: po wpisaniu kwoty „Insufficient balance” → no_funds (inne konto), bez zakupu', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('insufficient');
  assert.equal(r.status, 'no_funds', r.message);
  assert.match(r.message, /Insufficient balance/);
  assert.equal(await buys(), 0);
});

test('fomo: „Wallet connection failed” → odświeża stronę, kupuje i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  walletFailLoads = 0;
  const r = await run('walletfail');
  assert.equal(r.status, 'ready', r.message);
  assert.equal(walletFailLoads, 2, 'strona wczytana drugi raz (odświeżenie)');
  assert.equal(await buys(), 1);
});

test('fomo: „Posting” trwa dłużej niż zwykłe czekanie → czeka do końca wysyłania i zgłasza sukces', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('posting');
  assert.equal(r.status, 'ready', r.message);
});

test('fomo: sprzedaż na stronie po calloucie → Sell, 100%, „Sell ZCAT”, pozycja znika, cash rośnie, powrót na Buy', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await fomo.publish({ tokenAddress: 'nopos', chain: 'solana', text: TEXT, buyUsd: 2, sellOnPage: true });
  assert.equal(r.status, 'ready', r.message);
  assert.equal(r.bought, true);
  assert.equal(r.soldOnPage, true, r.message);
  assert.match(r.message, /sprzedałem pozycję na stronie fomo \(cash \$1\.20 → \$3\.05\)/);
  const ds = await pageOf(fomo).evaluate(() => ({ ...(globalThis as any).document.body.dataset }));
  assert.equal(ds.sells, '1', 'jedno kliknięcie sprzedaży');
  assert.equal(ds.selltab, '', 'wrócił na zakładkę Buy');
});

test('fomo: sprzedaż na stronie nie zadziałała → wynik bez soldOnPage (sprzedaż na łańcuchu), bez drugiego kliknięcia', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await fomo.publish({ tokenAddress: 'sellstuck', chain: 'solana', text: TEXT, buyUsd: 2, sellOnPage: true });
  assert.equal(r.status, 'ready', r.message);
  assert.equal(r.soldOnPage, undefined);
  assert.match(r.message, /Sprzedaż na stronie nie wyszła/);
  assert.equal(await pageOf(fomo).evaluate(() => (globalThis as any).document.body.dataset.sells), '1');
});

test('fomo: bez sellOnPage nic nie sprzedaje na stronie (jak dotąd)', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('nopos');
  assert.equal(r.status, 'ready', r.message);
  assert.equal(r.soldOnPage, undefined);
  assert.equal(await pageOf(fomo).evaluate(() => (globalThis as any).document.body.dataset.sells), undefined);
});

test('fomo: akcja „tylko sprzedaż” (po czasie trzymania) → bez zakupu i bez Thesis, Sell 100%, wróciło do cash', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await fomo.publish({ tokenAddress: 'holding', chain: 'solana', text: '', buyUsd: 0, sellOnly: true });
  assert.equal(r.status, 'ready', r.message);
  assert.equal(r.soldOnPage, true);
  assert.match(r.message, /Po czasie trzymania sprzedałem pozycję na stronie fomo \(cash \$1\.20 → \$3\.05\) — wróciło ok\. \$1\.85\./);
  const ds = await pageOf(fomo).evaluate(() => ({ ...(globalThis as any).document.body.dataset }));
  assert.equal(ds.buys, '0', 'bez zakupu');
  assert.equal(ds.sells, '1', 'jedna sprzedaż');
});
