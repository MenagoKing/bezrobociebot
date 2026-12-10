import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fomoProfileUrl, parseFomoUser } from '../../shared/fomoProfile.ts';
import type { AccountInfo } from '../../shared/types.ts';
import { buildServer } from '../src/api/server.ts';
import { createApp, stopServices } from '../src/app.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-fp-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
const appP = buildServer(ctx);
after(async () => {
  await (await appP).close();
  stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('profil FOMO: nazwa albo link → nazwa użytkownika', () => {
  for (const input of ['fuhfuh67', ' @fuhfuh67 ', 'fomo.family/fuhfuh67', 'https://www.fomo.family/fuhfuh67/?ref=x']) assert.equal(parseFomoUser(input), 'fuhfuh67', input);
  for (const input of ['', 'fomo.family/', 'https://fomo.family/tokens/solana/abc', 'https://evil.example/x', 'dwa słowa', '..']) assert.equal(parseFomoUser(input), null, input);
  assert.equal(fomoProfileUrl('fuhfuh67'), 'https://fomo.family/fuhfuh67');
  assert.equal(fomoProfileUrl(undefined), 'https://fomo.family/');
});

test('profil FOMO: zapis przy portfelu nie kasuje nazwy ani platformy; null usuwa', async () => {
  const app = await appP;
  const address = 'CcoSTc4u81HYGv94Z2PBXVh9q6BfdTXfDuszTNcydWdd';
  const put = (payload: object) => app.inject({ method: 'PUT', url: `/api/account/wallet-meta/${address}`, headers: { 'x-requested-with': 'soldesk' }, payload });
  const key = address.toLowerCase();

  await put({ name: 'Bot A', source: 'fomo' });
  const saved = (await put({ fomoUser: 'fuhfuh67' })).json<AccountInfo>();
  assert.equal(saved.walletFomoUsers?.[key], 'fuhfuh67');
  assert.equal(saved.walletNames?.[key], 'Bot A');
  assert.equal((await put({ source: null })).json<AccountInfo>().walletFomoUsers?.[key], 'fuhfuh67');
  assert.equal((await put({ fomoUser: 'tokens/x' })).statusCode, 400);
  assert.deepEqual((await put({ fomoUser: null })).json<AccountInfo>().walletFomoUsers, {});
});
