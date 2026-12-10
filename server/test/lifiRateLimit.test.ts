import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { RetryableError } from '../src/core/util.ts';
import { lifiQuote, lifiRateLimitedMs } from '../src/evm/lifi.ts';

test('LI.FI HTTP 429 → błąd do ponowienia z podpowiedzią o kluczu i pauza nowych zakupów', async () => {
  const srv = createServer((_req, res) => {
    res.statusCode = 429;
    res.end('{"code":1005}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  try {
    assert.equal(lifiRateLimitedMs(), 0);
    const p = { chainId: 56, fromToken: '0x0', toToken: '0x1', amount: 1n, from: '0x2', slippage: 0.01 };
    await assert.rejects(lifiQuote(base, null, p), (err: Error) => err instanceof RetryableError && /klucz LI\.FI/.test(err.message));
    const left = lifiRateLimitedMs();
    assert.ok(left > 100_000 && left <= 120_000, `pauza ${left} ms`);
    assert.equal(lifiRateLimitedMs(Date.now() + 121_000), 0);
  } finally {
    srv.close();
  }
});
