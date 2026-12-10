// Serwer w trybie deweloperskim: uruchomienie + restart po zmianie kodu (używane przez scripts/dev.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * Uruchamia `entry` w Node i restartuje go, gdy plik w `dirs` naprawdę się zmieni.
 *
 * Dlaczego nie `node --watch`: na Windows z włączonym zapisem czasu ostatniego dostępu (NTFS „System Managed” —
 * domyślnie) samo ODCZYTANIE pliku — przez antywirusa, edytor, git albo puppeteer przy logowaniu na pump.fun — zgłasza
 * zdarzenie „change”. `node --watch` restartował wtedy serwer bez żadnej zmiany w kodzie: w trakcie zapytania
 * (panel dostawał HTTP 502 z proxy Vite) albo w trakcie sesji. Tu restart jest tylko wtedy, gdy zmienił się czas
 * modyfikacji albo rozmiar pliku, albo plik doszedł lub zniknął.
 */
export function watchServer({ entry, dirs, env, ext = /\.(c|m)?[jt]s$|\.json$/, debounceMs = 150, log = console.log }) {
  /** plik → „czas modyfikacji:rozmiar” — porównywane przy każdym zdarzeniu */
  const stamps = new Map();
  const stampOf = (file) => {
    try {
      const s = fs.statSync(file);
      return s.isFile() ? `${s.mtimeMs}:${s.size}` : null;
    } catch {
      return null; // usunięty
    }
  };
  for (const dir of dirs) {
    for (const rel of fs.readdirSync(dir, { recursive: true })) {
      const file = path.join(dir, String(rel));
      if (!ext.test(file)) continue;
      const stamp = stampOf(file);
      if (stamp) stamps.set(file, stamp);
    }
  }

  let child = null;
  let closed = false;
  let timer = null;
  /** restarty jeden po drugim — kolejny czeka, aż poprzedni proces się zakończy (port, blokada katalogu danych) */
  let queue = Promise.resolve();

  const start = () => {
    const proc = spawn(process.execPath, [entry], { stdio: 'inherit', env });
    child = proc;
    proc.on('exit', (code) => {
      if (child !== proc) return; // zatrzymany przez restart albo close()
      child = null;
      if (!closed) log(`\nSerwer zakończył działanie${code ? ` (kod ${code})` : ''} — uruchomię go ponownie po zmianie w kodzie.`);
    });
  };

  const restart = async (file) => {
    if (closed) return;
    log(`\nZmiana w ${file} — restart serwera…`);
    const old = child;
    child = null;
    if (old && old.exitCode === null && old.signalCode === null) {
      await new Promise((resolve) => {
        old.once('exit', resolve);
        old.kill();
      });
    }
    if (!closed) start();
  };

  const watchers = dirs.map((dir) =>
    fs.watch(dir, { recursive: true }, (_type, name) => {
      if (!name) return;
      const file = path.join(dir, String(name));
      if (!ext.test(file)) return;
      const stamp = stampOf(file);
      if (stamp === (stamps.get(file) ?? null)) return; // sam odczyt (czas dostępu) albo zdarzenie bez zmiany pliku
      if (stamp) stamps.set(file, stamp);
      else stamps.delete(file);
      clearTimeout(timer);
      timer = setTimeout(() => {
        queue = queue.then(() => restart(file));
      }, debounceMs);
    }),
  );

  start();
  return {
    close() {
      closed = true;
      clearTimeout(timer);
      for (const w of watchers) w.close();
      child?.kill();
    },
  };
}
