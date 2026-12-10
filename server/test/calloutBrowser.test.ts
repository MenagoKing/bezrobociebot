import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { LOGGED_IN_MARKER, PumpCalloutBrowser, readLoginMarker, writeLoginMarker } from '../src/services/pumpCalloutBrowser.ts';

// Publikacja calloutu na atrapie strony pump.fun (localhost) w prawdziwym Chrome bez okna: sukces tylko wtedy,
// gdy okienko się zamknie i tekst pojawi się na stronie; przycisków spoza okienka („Share”, menu „Callout”) nie klikamy.
// Wymaga zainstalowanego Chrome — bez niego test jest pomijany.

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
 * Atrapa pump.fun, jak prawdziwa strona: przycisk „+” obok profilu to ikona z etykietą „Create” (bez tekstu), po
 * kliknięciu menu (New coin / Callout / …) → okienko z polem tekstu i „Post”. Panel handlu: zakładki Kup/Sprzedaj,
 * pole „Wprowadź kwotę w USD”, szybkie kupno $25 i przycisk zakupu pod polem.
 * Scenariusz w adresie tokena: /coin/ok (post pojawia się na stronie), /coin/reject (okienko zostaje otwarte),
 * /coin/silent (okienko się zamyka, ale postu nie widać), /coin/nosubmit (w okienku nie ma przycisku Post),
 * /coin/hidden (ukryta kopia „Create”), /coin/buystuck (zakup nic nie daje), /coin/buydisabled (zakup nieaktywny).
 */
const PAGE = (scenario: string) => `<!doctype html><html><head><title>pump.fun (atrapa)</title></head><body>
<header>${scenario === 'hidden' ? '<nav style="display:none"><button id="create-mobile">Create</button></nav>' : ''}${
  scenario === 'loggedout'
    ? '<button>Sign in</button></header><aside><a href="/profile/2c13787d-ca45">@MetaJeff_86+$44,925.77</a><a href="/profile/78a6af6b-ab56" aria-label="Open losther\'s profile">losther</a></aside><header>'
    : scenario === 'narrow'
      ? // wąski układ (okno 800 px): bez linku do własnego profilu, „Deposit” w nagłówku, „Sign in” w polu „Add your callout”
        '<button>Deposit</button></header><div aria-label="Add your callout"><button>Post</button><button>Sign in</button></div><header>'
      : '<a href="/profile/tester123" aria-label="@tester">tester</a>'
} <button id="create" aria-label="Create"><svg width="20" height="20"></svg></button> <button>Share</button></header>
<div id="menu"></div><main id="feed"></main>
${scenario === 'comments' ? '<form id="comments"><textarea id="comment" placeholder="Dodaj komentarz"></textarea><button type="button">Zamieść komentarz</button></form>' : ''}
<section id="trade"><div><button>Kup</button><button>Sprzedaj</button></div>
  <input id="amount" aria-label="Wprowadź kwotę w USD" placeholder="0">
  <div><button disabled>25%</button><button disabled>50%</button><button disabled>100%</button></div>
  <button id="buy" ${scenario === 'buydisabled' ? 'disabled' : ''}>Kup token</button>
  <div><button aria-label="Szybkie kupno $25">$25</button></div>
  ${scenario === 'livepanel' ? '<button id="addupd">Add an update</button><div id="updbox"></div>' : ''}</section>
<script>
  const scenario = ${JSON.stringify(scenario)};
  // pump.fun 10.12 (zrzut all_on_black): aktualizacja calloutu z panelu handlu
  const addupd = document.getElementById('addupd');
  if (addupd) addupd.onclick = () => {
    if (document.querySelector('[role="dialog"]')) return; // okienko zasłania panel
    const box = document.getElementById('updbox');
    box.innerHTML = '<textarea placeholder="Add an update to your callout"></textarea><button id="postupd2">Post update</button>';
    document.getElementById('postupd2').onclick = () => {
      const t = box.querySelector('textarea').value;
      box.innerHTML = '';
      setTimeout(() => { const it = document.createElement('div'); it.textContent = t; document.getElementById('feed').appendChild(it); }, 300);
    };
  };
  document.getElementById('buy').onclick = () => {
    if (scenario === 'buystuck') { fetch('/__buyclick'); return; }
    fetch('/__buy?usd=' + encodeURIComponent(document.getElementById('amount').value));
  };
  let menuOpens = 0;
  document.getElementById('create').onclick = () => {
    const m = document.getElementById('menu');
    menuOpens++;
    const fill = () => {
      m.innerHTML = scenario === 'menurich' || scenario === 'menuslow'
        // jak menu „+” na pump.fun: zwykłe divy bez ról, ikona + nazwa (wielkimi literami przez CSS) + opis pod spodem
        ? '<div class="item"><svg width="16" height="16"></svg><div><div style="text-transform:uppercase">Coin</div><div>Launch a new coin</div></div></div>' +
          '<div class="item" id="callout" style="cursor:pointer"><svg width="16" height="16"></svg><div><div style="text-transform:uppercase">Callout</div><div>Share your conviction with followers</div></div></div>'
        : '<a role="menuitem" href="/create">New coin</a><div role="menuitem">Go live</div><div role="menuitem" id="callout">Callout</div><div role="menuitem">Post bounty</div>';
      document.getElementById('callout').onclick = openCallout;
    };
    // menuslow: menu pojawia się z opóźnieniem (animacja), dopiero przy drugim kliknięciu „+”
    if (scenario === 'menuslow' && menuOpens < 2) return;
    if (scenario === 'menurich') setTimeout(fill, 1500);
    else fill();
  };
  const openCallout = () => {
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      if (scenario === 'calleng') {
        // angielska wersja okienka (jak na zrzucie użytkownika): przycisk publikacji to „Call $SWOLF”, a przed nim
        // ponad 10 innych przycisków (Close, Dismiss, Scan code, Get the app, boost, ikony…)
        d.innerHTML = '<button aria-label="Close">×</button><h3>Starknet Wolf</h3><span>Calling at MC $350K</span>' +
          '<textarea placeholder="Create a callout and alert your followers"></textarea><span>2000</span>' +
          '<p>Posting a callout requires holding $1 of $SWOLF.</p>' +
          '<div><b>Tip</b><button>Dismiss</button><p>To earn more callout rewards, make high-quality callouts.</p></div>' +
          '<div><b>Notify your followers</b><button>Get the app</button><button aria-label="Dismiss app upsell">×</button><a role="button">Scan code</a></div>' +
          '<button>This callout will receive a 2x rewards boost!</button>' +
          '<div><button aria-label="Add a photo or video"><svg width="9" height="9"></svg></button><button aria-label="Record a voice note"><svg width="9" height="9"></svg></button>' +
          '<button aria-label="Add poll"><svg width="9" height="9"></svg></button><button aria-label="Stickers"><svg width="9" height="9"></svg></button>' +
          '<button id="post">Call $SWOLF</button></div>';
      } else if (scenario === 'comments' || scenario === 'norole') {
        // pole w formularzu, przycisk „Ogłoś” w stopce POZA formularzem; przy „norole” okienko nie ma role="dialog"
        if (scenario === 'norole') d.removeAttribute('role');
        d.innerHTML = '<h2>Dodaj swój Callout</h2><form><textarea placeholder="Utwórz ogłoszenie i powiadom swoich obserwujących"></textarea></form>' +
          '<footer><button aria-label="Obraz"><svg width="10" height="10"></svg></button><button id="post">Ogłoś $SQL</button></footer>';
      } else if (scenario === 'photo' || scenario === 'photoinput') {
        // jak okienko ze zrzutu (07.12): pod polem rząd ikonek bez etykiet — zdjęcie, mikrofon, ankieta, naklejki.
        // „photo”: ikonka zdjęcia otwiera wybór pliku (ukryty input); „photoinput”: ikonka nic nie robi, jest tylko input
        d.innerHTML = '<h2>Dodaj swój Callout</h2><button aria-label="Zamknij">×</button><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="40">' +
          '<textarea placeholder="Utwórz ogłoszenie i powiadom swoich obserwujących"></textarea><span>2000</span>' +
          '<div><p>Powiadom swoich obserwujących</p><button>Pobierz aplikację</button><button>×</button></div>' +
          '<input type="file" id="photo-input" accept="image/*,video/*" style="display:none">' +
          '<div id="preview"></div>' +
          '<div style="display:flex;justify-content:space-between"><div><button id="ico-img"><svg width="16" height="16"></svg></button><button><svg width="16" height="16"></svg></button>' +
          '<button><svg width="16" height="16"></svg></button><button><svg width="16" height="16"></svg></button></div><button id="post">Ogłoś $SANTAHAT</button></div>';
      } else if (scenario === 'livecall' || scenario === 'liveupdsame' || scenario === 'livenoupd' || scenario === 'livepanel' || scenario === 'livereuse' || scenario === 'livelink') {
        // dokładnie tekst ze zrzutu z sesji 54 (angielska wersja): konto ma już aktywny callout na tym tokenie
        d.innerHTML = '<h3>Add your callout</h3><span>Musk hack Bitcoin $MHB Calling at MC $1.73K</span><textarea placeholder="Create a callout and alert your followers"></textarea><span>1945</span>' +
          '<p>Posting a callout requires holding $1 of $MHB.</p><p>You already have a live callout for $MHB. Post an update to it instead of a new callout.</p>' +
          (scenario === 'livenoupd' ? '' : '<button id="update">Update your callout</button>') + '<div><button>Get the app</button><button id="post" disabled>Call $MHB</button></div>';
      } else if (scenario === 'holdshort') {
        // 10.12 (MikeyyGOAT): „Call” AKTYWNY, choć pozycja $0.18 < $1 — kliknięcie nic nie daje, okienko zostaje
        d.innerHTML = '<h3>Add your callout</h3><textarea placeholder="Create a callout and alert your followers"></textarea>' +
          '<p>Posting a callout requires holding $1 of $MHB.</p><p>Posting a callout requires holding $1 of $MHB. You currently hold $0.18.</p>' +
          '<div><button>Get the app</button><button id="post">Call $MHB</button></div>';
        d.querySelector('#post').onclick = () => { document.title = 'CALL_CLICKED'; };
      } else if (scenario === 'holdlag') {
        // pozycja kupiona chwilę temu: pump.fun jeszcze jej nie widzi — „Ogłoś” nieaktywne, po 4 s się odblokowuje
        d.innerHTML = '<h2>Dodaj swój Callout</h2><textarea placeholder="Utwórz ogłoszenie i powiadom swoich obserwujących"></textarea>' +
          '<p>Publikacja ogłoszenia wymaga posiadania $1 $MHB. Obecnie posiadasz $0.00.</p><div><button id="post" disabled>Ogłoś $MHB</button></div>';
        setTimeout(() => { const b = document.getElementById('post'); if (b) b.disabled = false; }, 4000);
      } else if (scenario === 'announce' || scenario === 'announceoff') {
        // jak prawdziwe okienko „Dodaj swój Callout” (polska wersja): przycisk publikacji to „Ogłoś $SQL”
        d.innerHTML = '<h2>Dodaj swój Callout</h2><button aria-label="Zamknij">×</button>' +
          '<textarea placeholder="Utwórz ogłoszenie i powiadom swoich obserwujących"></textarea><span>2000</span>' +
          '<p>Publikacja ogłoszenia wymaga posiadania $1 $SQL.</p>' +
          '<div><p>Masz już aktywne ogłoszenie dla $SQL. Zamiast nowego ogłoszenia, opublikuj do niego aktualizację.</p><button id="update">Zaktualizuj swoje ogłoszenie</button></div>' +
          '<div><p>Powiadom swoich obserwujących</p><button>Pobierz aplikację</button><button>×</button><a>Skanuj kod</a></div>' +
          '<div><button aria-label="Obraz"><svg width="10" height="10"></svg></button><button id="post"' + (scenario === 'announceoff' ? ' disabled' : '') + '>Ogłoś $SQL</button></div>';
      } else {
        d.innerHTML = '<textarea></textarea> <button id="cancel">Cancel</button>' + (scenario === 'nosubmit' ? '' : ' <button id="post">Post</button>');
      }
      document.body.appendChild(d);
      const photo = document.getElementById('photo-input');
      if (photo) {
        if (scenario === 'photo') document.getElementById('ico-img').onclick = () => photo.click();
        photo.onchange = () => {
          const f = photo.files[0];
          if (!f) return;
          // wysyłanie pliku: „Ogłoś” nieaktywne, aż podgląd się pojawi
          const post = document.getElementById('post');
          post.disabled = true;
          setTimeout(() => {
            const img = document.createElement('img');
            img.src = URL.createObjectURL(f);
            img.dataset.name = f.name;
            document.getElementById('preview').appendChild(img);
            post.disabled = false;
          }, 800);
        };
      }
      const upd = document.getElementById('update');
      if (upd && scenario === 'livepanel') upd.onclick = () => { document.title = 'UPDATE_CLICKED'; d.remove(); };
      // 10.12 (Pieselelel): „Update your callout” tylko zamyka okienko; pod calloutem konta jest link „Update callout”,
      // który otwiera właściwe okienko aktualizacji (pole „Update your callout and alert your followers”)
      else if (upd && scenario === 'livelink') upd.onclick = () => {
        document.title = 'UPDATE_CLICKED';
        d.remove();
        const own = document.createElement('div');
        own.innerHTML = '<p>Pieselelel 4h — moj callout</p><a href="#" id="updlink">Update callout</a>';
        document.getElementById('feed').appendChild(own);
        document.getElementById('updlink').onclick = (e) => {
          e.preventDefault();
          const m = document.createElement('div');
          m.setAttribute('role', 'dialog');
          m.innerHTML = '<textarea placeholder="Update your callout and alert your followers"></textarea><button id="cancelm">Cancel</button><button id="postm">Update callout</button>';
          document.body.appendChild(m);
          document.getElementById('postm').onclick = () => {
            const t = m.querySelector('textarea').value;
            if (!t) return;
            m.remove();
            setTimeout(() => { const it = document.createElement('div'); it.textContent = t; document.getElementById('feed').appendChild(it); }, 300);
          };
        };
      };
      // 10.12 (zrzut pimp__chimp): ten sam element pola dostaje nowy opis i jest czyszczony, przyciski: Cancel + „Update callout”
      else if (upd && scenario === 'livereuse') upd.onclick = () => {
        document.title = 'UPDATE_CLICKED';
        const ta = d.querySelector('textarea');
        ta.value = '';
        ta.setAttribute('placeholder', 'Update your callout and alert your followers');
        [...d.querySelectorAll('p, #update, div')].forEach((x) => x.remove());
        const bar = document.createElement('div');
        bar.innerHTML = '<p>Updates do not count as new callouts and never lower your rewards.</p><button id="cancelupd">Cancel</button><button id="postupd3">Update callout</button>';
        d.appendChild(bar);
        document.getElementById('postupd3').onclick = () => {
          const t = ta.value;
          if (!t) return;
          d.remove();
          setTimeout(() => { const it = document.createElement('div'); it.textContent = t; document.getElementById('feed').appendChild(it); }, 300);
        };
      };
      else if (upd) upd.onclick = () => {
        document.title = 'UPDATE_CLICKED';
        const toFeed = (text) => setTimeout(() => {
          const item = document.createElement('div');
          item.className = 'callout-update';
          item.textContent = text;
          document.getElementById('feed').appendChild(item);
        }, 300);
        if (scenario === 'liveupdsame') {
          // wariant 2: to samo pole, przycisk zmienia się na aktywne „Update”
          const b = document.getElementById('post');
          b.textContent = 'Update';
          b.disabled = false;
          b.onclick = () => { const t = d.querySelector('textarea').value; d.remove(); toFeed(t); };
          return;
        }
        // wariant 1: okienko przełącza się na pole aktualizacji z „Post update”
        d.innerHTML = '<h3>Update your callout</h3><textarea placeholder="Add an update to your callout"></textarea><div><button id="cancelupd">Cancel</button><button id="postupd">Post update</button></div>';
        document.getElementById('postupd').onclick = () => { const t = d.querySelector('textarea').value; d.remove(); toFeed(t); };
      };
      const post = document.getElementById('post');
      if (post) post.onclick = () => {
        if (scenario === 'reject') return;
        const text = d.querySelector('textarea').value;
        const attached = d.querySelector('#preview img');
        if (attached) document.title = 'IMG:' + attached.dataset.name;
        d.remove();
        if (scenario !== 'silent') setTimeout(() => {
          const item = document.createElement('div');
          item.className = 'callout';
          item.textContent = text;
          document.getElementById('feed').appendChild(item);
        }, 300);
      };
  };
</script></body></html>`;

let server: http.Server;
let baseUrl = '';
let profileDir = '';
let browser: PumpCalloutBrowser;
/** stan „blockchaina” atrapy: wartość pozycji w USD (null = ceny nie da się ustalić), kliknięcia zakupu, ostatnia kwota */
let held: number | null = 0;
let buyClicks = 0;
let lastBuyUsd = '';

before(async () => {
  if (!chrome) return;
  process.env.CHROME_PATH ??= chrome;
  server = http.createServer((req, res) => {
    // zakup w atrapie: zapisuje kwotę jako wartość pozycji (to „widzi” holdingsUsd w testach zakupu)
    if (req.url?.startsWith('/__buy')) {
      buyClicks++;
      const usdParam = new URL(req.url, 'http://x').searchParams.get('usd');
      if (req.url.startsWith('/__buy?') && usdParam) {
        lastBuyUsd = usdParam;
        held = Number(usdParam);
      }
      res.writeHead(204);
      res.end();
      return;
    }
    const scenario = (req.url ?? '').match(/^\/coin\/([a-z]+)/)?.[1] ?? 'ok';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE(scenario));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-callout-'));
  browser = new PumpCalloutBrowser(profileDir, { baseUrl, headless: true, confirmMs: 2500 });
});

after(async () => {
  if (!chrome) return;
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(profileDir, { recursive: true, force: true });
});

const TEXT = 'Testowy callout z atrapy — $TEST leci';
const run = (scenario: string) => browser.open({ text: TEXT, tokenAddress: scenario, isSolana: true });

test('callout: ukryta kopia przycisku „Create” (menu na telefon) przed widocznym → klika widoczny, bez błędu „not clickable”', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('hidden');
  assert.equal(r.status, 'ready', r.message);
});

// 10.12 (petiteniga): pump.fun przy komunikacie „masz już aktywne ogłoszenie” ODRZUCA nowy callout, nawet gdy „Ogłoś”
// jest aktywne — dlatego wtedy od razu aktualizacja (wcześniej test zakładał kliknięcie „Ogłoś”)
test('callout: aktywne ogłoszenie przy AKTYWNYM „Ogłoś $SQL” → aktualizacja („Zaktualizuj swoje ogłoszenie”), nie nowy callout', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('announce');
  assert.equal(r.status, 'ready', r.message);
  assert.match(r.message, /Aktualizacja calloutu opublikowana/);
  assert.equal(r.liveCallout, true);
});

test('callout: „Ogłoś” nieaktywne przy aktywnym ogłoszeniu → „Zaktualizuj swoje ogłoszenie”, publikuje aktualizację (bez czekania 30 s)', { skip: !chrome && 'brak Chrome' }, async () => {
  const t0 = Date.now();
  const r = await run('announceoff');
  assert.equal(r.status, 'ready', r.message);
  assert.match(r.message, /Aktualizacja calloutu opublikowana/);
  assert.ok(Date.now() - t0 < 20_000, 'bez 30 s czekania na „pozycję”');
  const page = (browser as unknown as { page: { title: () => Promise<string> } }).page;
  assert.equal(await page.title(), 'UPDATE_CLICKED');
});

test('callout: angielskie okienko → klika „Call $SWOLF” (nie Dismiss, Get the app, boost ani ikony)', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('calleng');
  assert.equal(r.status, 'ready', r.message);
});

test('callout: pole komentarza na stronie i „Ogłoś” poza formularzem okienka → pisze w okienku i klika „Ogłoś”', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('comments');
  assert.equal(r.status, 'ready', r.message);
  const page = (browser as unknown as { page: { evaluate: <T>(fn: () => T) => Promise<T> } }).page;
  assert.equal(await page.evaluate(() => (globalThis as any).document.getElementById('comment').value), '', 'pole komentarza nietknięte');
});

test('callout: okienko bez role="dialog" → bierze nowe pole i znajduje „Ogłoś”', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('norole');
  assert.equal(r.status, 'ready', r.message);
});

test('callout: sukces dopiero, gdy okienko się zamknie i tekst widać na stronie', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('ok');
  assert.equal(r.status, 'ready', r.message);
});

test('callout: okienko zostaje otwarte po kliknięciu Post → nie zgłaszamy sukcesu', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('reject');
  assert.equal(r.status, 'partial', r.message);
  assert.match(r.message, /dalej jest otwarte/);
});

test('callout: okienko zamknięte, ale tekstu nie widać → wynik niepotwierdzony', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('silent');
  assert.equal(r.status, 'unconfirmed', r.message);
});

test('callout: brak przycisku Post w okienku → nie klika „Share” ani menu „Callout” poza okienkiem', { skip: !chrome && 'brak Chrome' }, async () => {
  const r = await run('nosubmit');
  assert.equal(r.status, 'partial', r.message);
  assert.match(r.message, /nie znalazłem przycisku publikacji/);
});

// ---------------------------------------------------------------------------
//  Zdjęcia (07.12): ikonka zdjęcia w lewym dolnym rogu okienka → plik → podgląd → „Ogłoś”
// ---------------------------------------------------------------------------
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
function photoFile(): string {
  const file = path.join(profileDir, '..', `1733580000000-abc123-santa_${process.pid}.png`);
  fs.writeFileSync(file, PNG_1PX);
  return file;
}
const pageTitle = () => (browser as unknown as { page: { title: () => Promise<string> } }).page.title();

test('zdjęcie: ikonka zdjęcia bez etykiety (rząd ikonek pod polem) → wybór pliku, czeka na podgląd i publikuje ze zdjęciem', { skip: !chrome && 'brak Chrome' }, async () => {
  const file = photoFile();
  try {
    const r = await browser.open({ text: TEXT, tokenAddress: 'photo', isSolana: true, imagePath: file });
    assert.equal(r.status, 'ready', r.message);
    assert.match(r.message, /Ze zdjęciem santa_\d+\.png/);
    assert.equal(await pageTitle(), `IMG:${path.basename(file)}`);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('zdjęcie: ikonka nie otwiera wyboru pliku → ukryte pole pliku okienka, publikuje ze zdjęciem', { skip: !chrome && 'brak Chrome' }, async () => {
  const file = photoFile();
  try {
    const r = await browser.open({ text: TEXT, tokenAddress: 'photoinput', isSolana: true, imagePath: file });
    assert.equal(r.status, 'ready', r.message);
    assert.equal(await pageTitle(), `IMG:${path.basename(file)}`);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('zdjęcie: okienko bez możliwości dodania zdjęcia → callout idzie bez zdjęcia, komunikat to mówi', { skip: !chrome && 'brak Chrome' }, async () => {
  const file = photoFile();
  try {
    const r = await browser.open({ text: TEXT, tokenAddress: 'ok', isSolana: true, imagePath: file });
    assert.equal(r.status, 'ready', r.message);
    assert.match(r.message, /nie dodałem/);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('logowanie: odpytywanie w tle nie przenosi okna z innej strony (np. logowania Google) z powrotem na pump.fun', { skip: !chrome && 'brak Chrome' }, async () => {
  const page = (browser as unknown as { page: { goto: (u: string) => Promise<unknown>; url: () => string } }).page;
  const elsewhere = baseUrl.replace('127.0.0.1', 'localhost') + '/accounts-google';
  await page.goto(elsewhere);
  const s = await browser.loginStatusIfOpen();
  assert.equal(s.state, 'unknown');
  assert.match(s.message, /poza pump\.fun/);
  assert.equal(page.url(), elsewhere, 'okno zostało na stronie logowania');
  // jawne „Zaloguj” (interaktywnie) wraca na pump.fun i czyta stan
  const s2 = await browser.checkLogin();
  assert.equal(s2.state, 'logged_in');
  assert.equal(s2.account, 'tester');
});

test('logowanie: „Sign in” na stronie z linkami do obcych profili (ranking, feed) → niezalogowany, nie „zalogowany”', { skip: !chrome && 'brak Chrome' }, async () => {
  const page = (browser as unknown as { page: { goto: (u: string) => Promise<unknown> } }).page;
  await page.goto(baseUrl + '/coin/loggedout');
  const s = await browser.loginStatusIfOpen();
  assert.equal(s.state, 'logged_out', s.message);
});

test('logowanie: wąski układ — „Deposit” w nagłówku, „Sign in” tylko w polu calloutu → zalogowany', { skip: !chrome && 'brak Chrome' }, async () => {
  const page = (browser as unknown as { page: { goto: (u: string) => Promise<unknown> } }).page;
  await page.goto(baseUrl + '/coin/narrow');
  const s = await browser.loginStatusIfOpen();
  assert.equal(s.state, 'logged_in', s.message);
});

test('logowanie: po ręcznym zalogowaniu w oknie konto przechodzi w tło, a po restarcie startuje od razu w tle', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-callout-bg-'));
  const opts = { baseUrl, headless: false, windowHeadless: true, confirmMs: 2500 };
  const b = new PumpCalloutBrowser(dir, opts);
  try {
    assert.equal(b.browserMode, 'window', 'nowe konto: okno do ręcznego logowania');
    const s = await b.checkLogin();
    assert.equal(s.state, 'logged_in', s.message);
    assert.equal(s.background, true);
    assert.equal(b.browserMode, 'background');
    assert.ok(fs.existsSync(path.join(dir, LOGGED_IN_MARKER)), 'zalogowanie zapamiętane w profilu');
    await b.close();

    const again = new PumpCalloutBrowser(dir, opts);
    assert.equal(again.browserMode, 'background');
    const s2 = await again.loginStatusIfOpen(); // przeglądarka nie działa, ale konto jest zalogowane → start w tle
    assert.equal(s2.state, 'logged_in', s2.message);
    assert.equal(s2.background, true);
    await again.close();
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('callout w tle nie doszedł do końca → okno tego konta otwiera się na stronie tokena do dokończenia', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-callout-manual-'));
  fs.writeFileSync(path.join(dir, LOGGED_IN_MARKER), 'x');
  const b = new PumpCalloutBrowser(dir, { baseUrl, headless: false, windowHeadless: true, confirmMs: 2000 });
  try {
    const r = await b.open({ text: TEXT, tokenAddress: 'reject', isSolana: true });
    assert.equal(r.status, 'partial', r.message);
    assert.match(r.message, /Otworzyłem okno Chrome/);
    assert.equal(b.browserMode, 'window');
    const page = (b as unknown as { page: { url: () => string } }).page;
    assert.match(page.url(), /\/coin\/reject$/, 'okno otwarte na stronie tokena');
    const s = await b.loginStatusIfOpen();
    assert.equal(s.state, 'logged_in');
    assert.equal(b.browserMode, 'window', 'poll nie zamyka okna do ręcznego dokończenia');
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
//  Wymóg pump.fun: callout tylko z portfela, który ma co najmniej $1 tokena
// ---------------------------------------------------------------------------
async function withBuyer(fn: (b: PumpCalloutBrowser) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-callout-buy-'));
  const b = new PumpCalloutBrowser(dir, {
    baseUrl,
    headless: true,
    confirmMs: 2500,
    buyWaitMs: 3000,
    walletAddress: 'W'.repeat(32),
    holdingsUsd: async () => held,
  });
  try {
    await fn(b);
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const runBuy = (b: PumpCalloutBrowser, scenario: string, buyUsd = 1.2) => b.open({ text: TEXT, tokenAddress: scenario, isSolana: true, buyUsd });

test('pump.fun: portfel ma ≥ $1 tokena → bez zakupu, „+” → Callout → publikacja', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  buyClicks = 0;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'ok');
    assert.equal(r.status, 'ready', r.message);
    assert.equal(buyClicks, 0, 'bez zakupu');
    assert.doesNotMatch(r.message, /Kupiłem/);
  });
});

test('pump.fun: portfel ma < $1 → kupuje za $1.20 (jeden raz), czeka na pozycję i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 0;
  buyClicks = 0;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'ok');
    assert.equal(r.status, 'ready', r.message);
    assert.equal(buyClicks, 1);
    assert.equal(lastBuyUsd, '1.2');
    assert.match(r.message, /^Kupiłem pozycję za \$1\.20/);
  });
});

test('pump.fun: zakup nie dał pozycji → partial, zakup NIE jest powtarzany', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 0;
  buyClicks = 0;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'buystuck');
    assert.equal(r.status, 'partial', r.message);
    assert.match(r.message, /Nie kupuję drugi raz/);
    assert.equal(buyClicks, 1, 'dokładnie jedno kliknięcie zakupu');
  });
});

test('pump.fun: przycisk zakupu nieaktywny (za mało SOL) → no_funds, nic nie kupuje', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 0;
  buyClicks = 0;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'buydisabled');
    assert.equal(r.status, 'no_funds', r.message);
    assert.equal(buyClicks, 0);
  });
});

test('pump.fun: wartości pozycji nie da się ustalić (brak ceny) → nie zgaduje, nic nie kupuje, próbuje opublikować', { skip: !chrome && 'brak Chrome' }, async () => {
  held = null;
  buyClicks = 0;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'ok');
    assert.equal(r.status, 'ready', r.message);
    assert.equal(buyClicks, 0);
  });
});

test('na żądanie (pump.fun): Chrome zamyka się po pracy, nazwa konta zostaje w profilu i wraca po restarcie bez startu Chrome', { skip: !chrome && 'brak Chrome' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-callout-ondemand-'));
  writeLoginMarker(dir, true);
  const lifecycle = { idleCloseMs: 800, recheckMs: 60_000, recheckJitterMs: 0, trustMarker: true };
  const opts = { baseUrl, headless: false, windowHeadless: true, confirmMs: 2500, lifecycle };
  const b = new PumpCalloutBrowser(dir, opts);
  const hasChrome = (x: PumpCalloutBrowser) => !!(x as unknown as { browser: unknown }).browser;
  try {
    const s = await b.checkLogin(); // jawne sprawdzenie: start Chrome
    assert.equal(s.state, 'logged_in', s.message);
    assert.equal(s.account, 'tester');
    for (const end = Date.now() + 8000; hasChrome(b) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
    assert.equal(hasChrome(b), false, 'Chrome zamknięty po bezczynności');
    assert.equal(readLoginMarker(dir)?.account, 'tester', 'nazwa konta zapisana w profilu');

    const again = new PumpCalloutBrowser(dir, opts); // „restart serwera”
    const t0 = Date.now();
    const s2 = await again.loginStatusIfOpen();
    assert.equal(s2.state, 'logged_in');
    assert.equal(s2.account, 'tester');
    assert.ok(Date.now() - t0 < 200 && !hasChrome(again), 'bez uruchamiania Chrome');
    await again.close();
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
//  Sesja 52 (06.12): menu „+” i świeżo kupiona pozycja
// ---------------------------------------------------------------------------
test('pump.fun: menu „+” jak na stronie — divy bez ról, ikona + „CALLOUT” + opis, menu z opóźnieniem → znajduje i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'menurich');
    assert.equal(r.status, 'ready', r.message);
  });
});

test('pump.fun: pierwsze kliknięcie „+” nie otwiera menu → klika „+” jeszcze raz i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'menuslow');
    assert.equal(r.status, 'ready', r.message);
  });
});

test('pump.fun: „wymaga posiadania $1 … posiadasz $0.00” tuż po zakupie → czeka, aż „Ogłoś” się odblokuje, i publikuje', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5; // pozycja jest na blockchainie (bot ją kupił), tylko strona jeszcze jej nie widzi
  buyClicks = 0;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'holdlag');
    assert.equal(r.status, 'ready', r.message);
    assert.equal(buyClicks, 0, 'strona nie kupuje drugi raz');
  });
});

test('porażka calloutu → zrzut strony i lista przycisków w data/callout-debug, nazwa zrzutu w komunikacie', { skip: !chrome && 'brak Chrome' }, async () => {
  const { env } = await import('../src/config/env.ts');
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'nosubmit');
    assert.equal(r.status, 'partial');
    const m = r.message.match(/\[zrzut: (callout-debug\/[^\]]+\.png)\]/);
    assert.ok(m, r.message);
    const png = path.join(env.dataDir, m[1]!);
    assert.ok(fs.existsSync(png), 'zrzut zapisany');
    const info = JSON.parse(fs.readFileSync(png.replace(/\.png$/, '.json'), 'utf8'));
    assert.equal(info.site, 'pumpfun');
    assert.ok(Array.isArray(info.buttons) && info.buttons.includes('Cancel'), JSON.stringify(info.buttons));
  });
});

test('pump.fun: „You already have a live callout for $MHB” (zrzut z sesji 54) → „Update your callout” → nowe pole → „Post update”', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const t0 = Date.now();
    const r = await runBuy(b, 'livecall');
    assert.equal(r.status, 'ready', r.message);
    assert.match(r.message, /Aktualizacja calloutu opublikowana/);
    assert.ok(Date.now() - t0 < 20_000, 'bez czekania 30 s');
  });
});

test('pump.fun: aktualizacja w tym samym polu (przycisk zmienia się na „Update”) → publikuje aktualizację', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'liveupdsame');
    assert.equal(r.status, 'ready', r.message);
    assert.match(r.message, /Aktualizacja calloutu opublikowana/);
  });
});

test('pump.fun: aktywny callout, ale bez przycisku aktualizacji → duplicate (konto odpada), nic nie klika', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'livenoupd');
    assert.equal(r.status, 'duplicate', r.message);
    assert.match(r.message, /nie ma przycisku aktualizacji/);
  });
});


test('pump.fun 10.12: ten sam element pola dostaje opis „Update your callout…” → wpisuje tekst i klika „Update callout”', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'livereuse');
    assert.equal(r.status, 'ready', r.message);
    assert.match(r.message, /Aktualizacja calloutu opublikowana/);
    assert.equal(r.liveCallout, true);
  });
});

test('pump.fun: „Add an update” w panelu handlu to notatka do zakupu — bot go NIE klika (partial, nie fałszywy sukces)', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'livepanel');
    assert.equal(r.status, 'partial', r.message);
    assert.equal(r.liveCallout, true);
    const updbox = await (b as unknown as { page: { evaluate: <T>(fn: () => T) => Promise<T> } }).page.evaluate(() => (globalThis as any).document.getElementById('updbox')?.innerHTML ?? '');
    assert.equal(updbox, '', 'panel „Add an update” nietknięty');
  });
});

test('pump.fun 10.12: „Update your callout” tylko zamyka okienko → link „Update callout” pod calloutem → aktualizacja', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'livelink');
    assert.equal(r.status, 'ready', r.message);
    assert.match(r.message, /Aktualizacja calloutu opublikowana/);
  });
});

test('pump.fun 10.12: „You currently hold $0.18” przy AKTYWNYM „Call” → czeka, nie klika, no_position (inne konto)', { skip: !chrome && 'brak Chrome' }, async () => {
  held = 5;
  await withBuyer(async (b) => {
    const r = await runBuy(b, 'holdshort');
    assert.equal(r.status, 'no_position', r.message);
    assert.match(r.message, /masz \$0\.18/);
    const title = await (b as unknown as { page: { title: () => Promise<string> } }).page.title();
    assert.notEqual(title, 'CALL_CLICKED', '„Call” nie kliknięty');
  });
});
