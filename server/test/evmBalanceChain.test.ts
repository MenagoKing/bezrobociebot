import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createApp, stopServices } from '../src/app.ts';

// Salda portfeli EVM bez tokena z sieci EVM: BNB Chain, a gdy wyłączona — pierwsza włączona sieć.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-evmchain-'));
const ctx = createApp({ dbFile: path.join(dir, 'test.db') });
after(async () => {
  await stopServices(ctx);
  ctx.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const chosen = () => (ctx.wallet as unknown as { evmChain(): string | null }).evmChain();
function enable(...keys: string[]): void {
  const evm = structuredClone(ctx.settings.get().evm);
  for (const c of evm.chains) c.enabled = keys.includes(c.key);
  ctx.settings.update('evm', evm);
}

test('domyślna sieć sald EVM to BNB Chain, także gdy inna jest wyżej na liście', () => {
  enable('robinhood', 'bsc');
  assert.equal(chosen(), 'bsc');
  enable('robinhood', 'base');
  assert.equal(chosen(), 'robinhood');
  enable();
  assert.equal(chosen(), null);
});
