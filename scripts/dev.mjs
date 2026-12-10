// Tryb deweloperski: serwer (z automatycznym restartem po zmianie kodu) + Vite (panel z HMR, proxy /api → serwer).
// Zmiany w kodzie panelu pojawiają się w przeglądarce od razu, zmiany serwera restartują go sam — bez ręcznego npm start.
import fs from 'node:fs';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { watchServer } from './watch-server.mjs';

const win = process.platform === 'win32';

// port serwera jak w server/src/config/env.ts (PORT z .env albo 8787) — Vite dostaje go do proxy
if (fs.existsSync('.env')) process.loadEnvFile('.env');
const port = Number(process.env.PORT || 8787);

/** Czy port jest wolny — zajęty zwykle oznacza, że działa jeszcze serwer z `npm start`. */
function portFree(p) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(p, '127.0.0.1');
  });
}

/** PID procesu nasłuchującego na porcie (Windows: netstat), albo null. */
function pidOnPort(p) {
  if (!win) return null;
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
    const line = out.split(/\r?\n/).find((l) => new RegExp(`:${p}\\s+\\S+\\s+LISTENING`, 'i').test(l));
    return line ? Number(line.trim().split(/\s+/).pop()) : null;
  } catch {
    return null;
  }
}

if (!(await portFree(port))) {
  const pid = pidOnPort(port);
  console.error(`\nPort ${port} jest zajęty — działa jeszcze serwer uruchomiony przez "npm start"${pid ? ` (PID ${pid})` : ''}.`);
  console.error('Zatrzymaj go: Ctrl+C w karcie terminala, w której działa "npm start" (nie w tej)');
  if (pid) console.error(`albo tutaj poleceniem:  Stop-Process -Id ${pid}`);
  console.error('i uruchom ponownie: npm.cmd run dev\n');
  process.exit(1);
}

console.log(`\nSolDesk (tryb deweloperski): panel http://127.0.0.1:5173 — zmiany w kodzie wczytują się same.`);
console.log('Uwaga: zmiana kodu serwera restartuje go; otwarta sesja wraca wtedy jako wstrzymana.\n');

const env = { ...process.env, PORT: String(port) };
// serwer restartuje się tylko po PRAWDZIWEJ zmianie kodu — nie `node --watch`, który na Windows restartował go
// też przy samym odczycie pliku (antywirus, logowanie na pump.fun), zrywając zapytania z panelu (HTTP 502)
const server = watchServer({ entry: 'server/src/index.ts', dirs: ['server/src', 'shared'], env });
const web = spawn(win ? 'npm.cmd' : 'npm', ['run', 'dev', '-w', 'web'], { stdio: 'inherit', shell: win, env });
const stop = () => {
  server.close();
  web.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
web.on('exit', (code) => code && stop());
