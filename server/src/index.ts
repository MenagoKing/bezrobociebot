import path from 'node:path';
import { buildServer } from './api/server.ts';
import { createApp, startServices, stopServices } from './app.ts';
import { env } from './config/env.ts';
import { acquireInstanceLock } from './core/instanceLock.ts';
import { logger, sanitize } from './core/logger.ts';
import { errorMessage } from './core/util.ts';

// przed czymkolwiek, co dotyka bazy i kolejki zleceń — druga kopia na tych samych danych wykonałaby te same zlecenia
try {
  acquireInstanceLock(path.join(env.dataDir, 'soldesk.lock'));
} catch (err) {
  // console.error — logger pisze do pliku asynchronicznie i komunikat zginąłby przy natychmiastowym wyjściu
  console.error(`[SolDesk] ${errorMessage(err)}`);
  process.exit(1);
}

const ctx = createApp();

process.on('unhandledRejection', (reason) => {
  ctx.errors.record('process.unhandledRejection', reason);
});

process.on('uncaughtException', (err) => {
  // stan jest w bazie; po restarcie (Docker/systemd) sesja wróci jako wstrzymana
  logger.fatal({ err: sanitize(errorMessage(err)), stack: sanitize(err.stack ?? '') }, 'nieprzechwycony wyjątek — zamykanie');
  try {
    ctx.errors.record('process.uncaughtException', err);
    stopServices(ctx);
    ctx.db.close();
  } finally {
    process.exit(1);
  }
});

await startServices(ctx);
const app = await buildServer(ctx);
await app.listen({ port: env.port, host: env.host });
logger.info(
  { url: `http://${env.host}:${env.port}`, live: env.liveTradingEnabled },
  'SolDesk uruchomiony',
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'zamykanie…');
  // systemd daje 30 s (TimeoutStopSec) — do 22 s czekamy na trwające callouty, potem zwykłe zamykanie (do 28 s łącznie)
  const force = setTimeout(() => process.exit(1), 28_000);
  force.unref();
  try {
    const t0 = Date.now();
    const idle = await ctx.calloutAuto.drain(22_000);
    logger.info({ ms: Date.now() - t0, idle }, idle ? 'zamykanie: trwające callouty dokończone' : 'zamykanie: callout dalej trwa — przerywam');
  } catch (err) {
    logger.warn({ err: errorMessage(err) }, 'zamykanie: czekanie na callouty nie wyszło');
  }
  try {
    stopServices(ctx);
    await app.close();
    ctx.db.close();
  } catch (err) {
    logger.error({ err: errorMessage(err) }, 'błąd przy zamykaniu');
  }
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
