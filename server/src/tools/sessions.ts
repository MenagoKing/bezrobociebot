// Przenoszenie logowań kont na inny komputer:  node server/src/tools/sessions.ts export | import | clean
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.ts';
import { acquireInstanceLock } from '../core/instanceLock.ts';
import { Vault } from '../security/vault.ts';
import { cleanSessionFiles, exportSessions, importSessions } from '../services/sessionTransfer.ts';

function fail(text: string): never {
  console.error(`[SolDesk] ${text}`);
  process.exit(1);
}

const command = process.argv[2];
if (command !== 'export' && command !== 'import' && command !== 'clean') fail('Użycie: node server/src/tools/sessions.ts export | import | clean');
if (!fs.existsSync(env.dataDir)) fail(`Brak katalogu danych ${env.dataDir}`);

// działający serwer trzyma profile otwarte (i sam je uruchamia) — wymagamy zatrzymania
let release: () => void;
try {
  release = acquireInstanceLock(path.join(env.dataDir, 'soldesk.lock'));
} catch (err) {
  fail((err as Error).message);
}

if (command === 'clean') {
  console.log(`Usunięto plików eksportu: ${cleanSessionFiles(env.dataDir)}`);
} else {
  // bez tego sejf utworzyłby NOWY klucz, którym niczego z eksportu nie da się odczytać
  if (!env.masterKey && !fs.existsSync(path.join(env.dataDir, 'master.key'))) fail('Brak klucza głównego: skopiuj data/master.key albo ustaw MASTER_KEY w .env');
  const vault = Vault.load(env.masterKey, env.dataDir, (m) => console.warn(m));
  const run = command === 'export' ? exportSessions : importSessions;
  const r = await run({ dataDir: env.dataDir, vault, log: (line) => console.log(line) });
  console.log(`\n${command === 'export' ? 'Wyeksportowano' : 'Wczytano'} profili: ${r.done.length} · bez ciasteczek: ${r.empty.length} · błędy: ${r.failed.length}`);
  for (const f of r.failed) console.log(`  ${f.profile}: ${f.error}`);
  if (r.done.length + r.empty.length + r.failed.length === 0) console.log(command === 'export' ? 'Nie ma zalogowanych profili.' : 'Nie ma plików eksportu w profilach.');
  process.exitCode = r.failed.length ? 1 : 0;
}
release();
