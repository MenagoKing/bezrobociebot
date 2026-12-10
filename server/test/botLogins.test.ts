import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createApp, stopServices } from '../src/app.ts';

// Login i hasło do pump.fun przypisane do portfela bota: hasło szyfrowane, nie wraca w danych konta.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-bl-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
after(async () => {
  await stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('logowanie pump.fun bota: zapis, podgląd, zmiana bez hasła, usunięcie', async () => {
  const address = ctx.account.generateWallet('solana').address;

  const info = ctx.account.setBotLogin(address, { login: ' bot@example.com ', password: 's3cret' });
  assert.deepEqual(
    info.botLogins?.map((l) => ({ address: l.address, login: l.login, hasPassword: l.hasPassword })),
    [{ address, login: 'bot@example.com', hasPassword: true }],
  );
  assert.ok(!JSON.stringify(info).includes('s3cret'));
  assert.deepEqual(await ctx.account.revealBotLogin(address), { login: 'bot@example.com', password: 's3cret' });

  // zmiana loginu bez podania hasła zostawia stare hasło
  ctx.account.setBotLogin(address, { login: 'nowy' });
  assert.deepEqual(await ctx.account.revealBotLogin(address), { login: 'nowy', password: 's3cret' });

  assert.throws(() => ctx.account.setBotLogin('So11111111111111111111111111111111111111112', { login: 'x' }), /Nie ma takiego portfela/);
  assert.throws(() => ctx.account.setBotLogin(address, { login: '  ' }), /Podaj login/);

  assert.equal(ctx.account.deleteBotLogin(address).botLogins?.length, 0);
});
