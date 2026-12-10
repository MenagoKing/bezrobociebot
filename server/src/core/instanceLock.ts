import fs from 'node:fs';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // sygnał 0 nic nie wysyła — tylko sprawdza, czy proces istnieje
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // istnieje, ale należy do innego użytkownika
  }
}

/**
 * Blokada „jedna instancja na katalog danych”. Dwie kopie serwera na tej samej bazie wykonywałyby te same
 * zlecenia (druga przy starcie oznacza zlecenia pierwszej jako przerwane i rusza kolejkę) — podwójne kupna/sprzedaże.
 * Plik zawiera PID właściciela; blokada po procesie, który już nie żyje (awaria, kill), jest przejmowana.
 * Zwraca funkcję zwalniającą (wywoływaną też automatycznie przy wyjściu z procesu).
 */
export function acquireInstanceLock(file: string): () => void {
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let pid = 0;
      try {
        pid = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
      } catch {
        // plik zniknął między próbami albo jest nieczytelny — spróbujemy jeszcze raz
      }
      if (pid > 0 && pid !== process.pid && isAlive(pid)) {
        throw new Error(
          `SolDesk już działa na tych samych danych (PID ${pid}). Zatrzymaj tamtą kopię przed uruchomieniem kolejnej. ` +
            `Jeśli to pomyłka (np. PID należy już do innego programu), usuń plik ${file}.`,
        );
      }
      fs.rmSync(file, { force: true }); // blokada po martwym procesie
      continue;
    }
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      process.off('exit', release);
      try {
        if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.rmSync(file, { force: true });
      } catch {
        // pliku już nie ma — nic do zrobienia
      }
    };
    process.on('exit', release);
    return release;
  }
  throw new Error(`Nie udało się założyć blokady instancji (${file})`);
}
