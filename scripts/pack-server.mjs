// Paczka do przeniesienia bota na serwer:  npm run server:pack  (bot musi być zatrzymany)
// 1) eksport logowań kont (npm run sessions:export), 2) jedno archiwum .tgz obok folderu projektu: kod, .env i data/
// z master.key, bazą i pełnymi profilami kont (razem z cache Chrome — ok. 200 MB na profil), bez node_modules.
// Na serwerze: tar -xzf …, npm ci, npm run build, npm run sessions:import, npm start (szczegóły: README).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const data = path.join(root, 'data');
const skipExport = process.argv.includes('--bez-eksportu');

function fail(text) {
  console.error(`[SolDesk] ${text}`);
  process.exit(1);
}

// działający bot trzyma bazę i profile otwarte — paczka byłaby niespójna
const lock = path.join(data, 'soldesk.lock');
if (fs.existsSync(lock)) {
  const pid = Number.parseInt(fs.readFileSync(lock, 'utf8').trim(), 10);
  let alive = false;
  if (pid > 0 && pid !== process.pid) {
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (err) {
      alive = err.code === 'EPERM';
    }
  }
  if (alive) fail(`Bot działa (PID ${pid}). Zatrzymaj go (Ctrl+C w oknie z npm run dev / npm start) i uruchom to polecenie jeszcze raz.`);
}

const envFile = path.join(root, '.env');
const envKey = fs.existsSync(envFile) && /^MASTER_KEY=\S/m.test(fs.readFileSync(envFile, 'utf8'));
if (!envKey && !fs.existsSync(path.join(data, 'master.key'))) {
  fail('Brak klucza głównego (data/master.key ani MASTER_KEY w .env) — bez niego serwer nie odszyfruje kluczy portfeli.');
}

if (!skipExport) {
  console.log('1/2 Eksport logowań kont (każdy profil po kolei, chwilę to potrwa)…\n');
  const exp = spawnSync(process.execPath, ['server/src/tools/sessions.ts', 'export'], { cwd: root, stdio: 'inherit' });
  if (exp.status === null) fail('Eksport przerwany.');
  if (exp.status !== 0) console.warn('\nUwaga: części profili nie udało się wyeksportować (lista wyżej) — te konta zalogujesz na serwerze ręcznie.');
}

const PROFILE_DIRS = ['pumpfun-chrome', 'gmgn-chrome', 'fomo-chrome'];
const countWith = (file) =>
  PROFILE_DIRS.reduce((n, dir) => {
    const base = path.join(data, dir);
    if (!fs.existsSync(base)) return n;
    return n + fs.readdirSync(base).filter((p) => fs.existsSync(path.join(base, p, file))).length;
  }, 0);
const loggedIn = countWith('.soldesk-logged-in');
const exported = countWith('.soldesk-session.enc');

const EXCLUDE = [
  // zależności i zbudowany panel — na serwerze: npm ci && npm run build
  'node_modules',
  'web/dist',
  '*.log',
  // dane robocze, których serwer nie potrzebuje
  'data/soldesk.lock',
  'data/logs',
  'data/wylogowane-*',
  'data/archiwum-*',
  'server/fomo_cookies.json',
  // profile kont jadą w całości (z cache); pomijamy tylko blokady po działającym Chrome — stara blokada
  // z innego komputera potrafi zatrzymać start przeglądarki na serwerze
  'Singleton*',
  'DevToolsActivePort',
  'lockfile',
];
const entries = fs.readdirSync(root).filter((n) => !['.git', '.claude', 'node_modules'].includes(n) && !n.endsWith('.log'));

const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
const out = path.join(path.dirname(root), `soldesk-serwer-${stamp}.tgz`);
// Windows: tar.exe z systemu (bsdtar); tar z Git Bash inaczej rozumie ścieżki z „C:”
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

console.log(`\n${skipExport ? '' : '2/2 '}Pakowanie do ${out}…`);
const r = spawnSync(tar, ['-czf', out, ...EXCLUDE.flatMap((e) => ['--exclude', e]), ...entries], { cwd: root, stdio: 'inherit' });
if (r.status !== 0) {
  fs.rmSync(out, { force: true });
  fail(`Pakowanie nie powiodło się (tar: kod ${r.status ?? r.error?.message}).`);
}

const mb = (fs.statSync(out).size / 1024 / 1024).toFixed(0);
console.log(`
Gotowe: ${out} (${mb} MB)
Konta z przeniesionym logowaniem: ${exported} z ${loggedIn} zalogowanych.

UWAGA: w paczce jest master.key i baza z kluczami portfeli — kto ma ten plik, ma dostęp do wszystkich portfeli.
Przenieś go tylko szyfrowanym kanałem (pulpit zdalny / scp), nie przez komunikator ani WeTransfer, i usuń po rozpakowaniu.
Nie uruchamiaj już bota na tym komputerze — dwie kopie handlowałyby tymi samymi portfelami.`);
