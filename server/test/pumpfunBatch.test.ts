import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createApp, stopServices } from '../src/app.ts';

// Hurtowe konta pump.fun: pary BNB + Solana z jedną nazwą, wyłączone, platforma pump.fun, grupa 'generated'.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-pfb-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
after(async () => {
  await stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('generowanie hurtowe kont pump.fun', async () => {
  const r = ctx.account.generatePumpfunAccounts(3);
  assert.equal(r.created, 3);
  assert.deepEqual(r.labels, ['Pump gen 001', 'Pump gen 002', 'Pump gen 003']);
  const ws = r.account.tradingWallets;
  assert.equal(ws.length, 6);
  for (const label of r.labels) {
    const pair = ws.filter((w) => w.label === label);
    assert.deepEqual(pair.map((w) => w.kind).sort(), ['evm', 'solana']);
  }
  assert.ok(ws.every((w) => !w.enabled));
  for (const w of ws) {
    assert.equal(r.account.walletSources?.[w.address.toLowerCase()], 'pumpfun');
    assert.equal(r.account.walletGroups?.[w.address.toLowerCase()], 'generated');
  }
  // klucze działają (szyfrowane, do podglądu)
  assert.ok((await ctx.account.revealTradingWallet(ws[0]!.id)).length > 20);
  // kolejna partia numeruje dalej, bez powtórzeń
  assert.deepEqual(ctx.account.generatePumpfunAccounts(2).labels, ['Pump gen 004', 'Pump gen 005']);
  assert.throws(() => ctx.account.generatePumpfunAccounts(0));
  assert.throws(() => ctx.account.generatePumpfunAccounts(201));
});
