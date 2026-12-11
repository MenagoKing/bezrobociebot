import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createApp, stopServices } from '../src/app.ts';
import { useLegacySizing } from './legacySizing.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';

// Migracja 10: zakładki Boty już nie ma — aktywny bot i boty w rezerwie stają się portfelami handlowymi.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-bots-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
useLegacySizing(ctx);
after(async () => {
  await stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function insertSession(mode: 'live' | 'paper'): number {
  return ctx.db.run(
    `INSERT INTO sessions (token_address, token_name, token_symbol, pair_address, token_json, mode, data_source, status, started_at,
       start_capital_sol, start_capital_usd, start_sol_usd, config_snapshot)
     VALUES ('T', 'Token', 'TKN', 'P', '{}', ?, 'live', 'ended', 0, 1, 100, 100, '{}')`,
    mode,
  ).lastInsertRowid;
}
const insertPosition = (sessionId: number, status: 'open' | 'closed') =>
  ctx.db.run(
    `INSERT INTO positions (session_id, wallet_id, status, opened_at, amount, entry_price_sol, entry_price_usd, cost_sol, peak_price_sol)
     VALUES (?, 0, ?, 0, 1, 1, 1, 1, 1)`,
    sessionId,
    status,
  ).lastInsertRowid;
const insertOrder = (sessionId: number, status: string) =>
  ctx.db.run(
    `INSERT INTO orders (session_id, wallet_id, side, reason, status, next_attempt_at, created_at, updated_at) VALUES (?, 0, 'sell', 'test', ?, 0, 0, 0)`,
    sessionId,
    status,
  ).lastInsertRowid;
const walletIdOf = (table: 'positions' | 'orders', id: number) => ctx.db.get<{ wallet_id: number }>(`SELECT wallet_id FROM ${table} WHERE id = ?`, id)!.wallet_id;

/** Cofa bazę do wersji 9 (przed migracją botów). Kolumny dodane późniejszymi migracjami trzeba przy tym usunąć. */
function rewindToBotsMigration(): void {
  ctx.db.run('ALTER TABLE wallet_meta DROP COLUMN fomo_user');
  ctx.db.run('ALTER TABLE trading_wallets DROP COLUMN tier');
  ctx.db.run('ALTER TABLE sessions DROP COLUMN wallet_tier');
  ctx.db.run('UPDATE schema_version SET version = ?', 9);
}

test('migracja botów: aktywny bot → włączony portfel handlowy, rezerwa → wyłączone, pozycje live przepięte', async () => {
  // stan sprzed migracji: bot w rezerwie, aktywny bot z nazwą, jeden portfel handlowy, bot EVM
  const reserve = ctx.account.generateWallet('solana').address;
  const main = (await ctx.account.changeWallet({ kind: 'solana', source: 'generate' })).address;
  const extra = ctx.account.addTradingWallet({ kind: 'solana', source: 'generate', label: 'Portfel 2' }).wallet;
  const evm = ctx.account.generateWallet('evm').address;
  ctx.account.setWalletMeta(main, { name: 'Mój bot' });
  ctx.account.setBotLogin(main, { login: 'ja@example.com', password: 'tajne' });

  const live = insertSession('live');
  const paper = insertSession('paper');
  const openLive = insertPosition(live, 'open');
  const closedLive = insertPosition(live, 'closed');
  const openPaper = insertPosition(paper, 'open');
  const pendingLive = insertOrder(live, 'pending');
  const filledLive = insertOrder(live, 'filled');

  rewindToBotsMigration();
  assert.equal(ctx.db.migrate(), MIGRATIONS.length);

  const acc = ctx.account.get();
  assert.equal(acc.walletAddress, '', 'portfel główny Solany znika z profilu');
  assert.equal(acc.secrets.find((s) => s.name === 'wallet_private_key')?.isSet, false);
  assert.equal(acc.archivedWallets.filter((w) => w.kind === 'solana').length, 0, 'rezerwa przeniesiona w całości');

  const sol = acc.tradingWallets.filter((w) => w.kind === 'solana');
  const migratedMain = sol.find((w) => w.address === main)!;
  const migratedReserve = sol.find((w) => w.address === reserve)!;
  assert.deepEqual(
    sol.map((w) => [w.address, w.enabled]),
    [
      [extra.address, true],
      [main, true],
      [reserve, false],
    ],
  );
  assert.equal(migratedMain.label, 'Mój bot', 'nazwa bota przechodzi na portfel');
  assert.equal(migratedReserve.label, 'Bot (rezerwa)');

  // ten sam klucz dalej się odszyfrowuje (AAD bez zmian) i pasuje do adresu
  assert.equal(ctx.account.getKeypair(migratedMain.id).address, main);
  assert.equal(ctx.account.getKeypair(migratedReserve.id).address, reserve);
  // live handluje z włączonych portfeli: bez slotu „główny”
  assert.deepEqual(
    ctx.account.walletSlots('solana', { requireKey: true }).map((s) => s.address),
    [extra.address, main],
  );
  assert.equal(acc.botLogins?.find((l) => l.address === main)?.login, 'ja@example.com', 'login pump.fun zostaje przy adresie');

  // otwarta pozycja i niezakończone zlecenie live sprzedadzą się z właściwego klucza; historia i paper bez zmian
  assert.equal(walletIdOf('positions', openLive), migratedMain.id);
  assert.equal(walletIdOf('orders', pendingLive), migratedMain.id);
  assert.equal(walletIdOf('positions', closedLive), 0);
  assert.equal(walletIdOf('orders', filledLive), 0);
  assert.equal(walletIdOf('positions', openPaper), 0);

  // EVM nie jest ruszany
  assert.equal(acc.evmWalletAddress, evm);
  assert.equal(acc.secrets.find((s) => s.name === 'evm_private_key')?.isSet, true);
});

test('ponowne uruchomienie migracji botów niczego nie dubluje', () => {
  const before = ctx.account.get().tradingWallets.length;
  rewindToBotsMigration();
  ctx.db.migrate();
  assert.equal(ctx.account.get().tradingWallets.length, before);
});
