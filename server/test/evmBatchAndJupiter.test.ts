import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, parseAbi, type Hex, type PublicClient } from 'viem';
import { MULTICALL3, readEvmBalances } from '../src/evm/balances.ts';
import { jupiterEndpoint } from '../src/execution/jupiterExecutor.ts';

const ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  'function getEthBalance(address addr) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
]);
const TOKEN = '0x55d398326f99059fF775485246999027B3197955';

/** Atrapa węzła: liczy zapytania i sam wykonuje aggregate3. Portfel nr n ma n natywnej i 2n tokena. */
function fakeNode(opts: { multicall?: boolean; fail?: boolean } = {}) {
  const seen: string[] = [];
  const num = (a: string) => BigInt(`0x${a.slice(-4)}`);
  const client = createPublicClient({
    transport: custom(
      {
        request: async ({ method, params }: { method: string; params: any[] }) => {
          seen.push(method);
          if (method === 'eth_getCode') return opts.multicall === false ? '0x' : '0x60';
          if (opts.fail) throw new Error('HTTP 429');
          const { args } = decodeFunctionData({ abi: ABI, data: params[0].data });
          const result = (args![0] as unknown as { callData: Hex }[]).map(({ callData }) => {
            const call = decodeFunctionData({ abi: ABI, data: callData });
            const value =
              call.functionName === 'decimals'
                ? encodeFunctionResult({ abi: ABI, functionName: 'decimals', result: 18 })
                : encodeFunctionResult({ abi: ABI, functionName: 'balanceOf', result: num(call.args![0] as string) * (call.functionName === 'balanceOf' ? 2n : 1n) * 10n ** 18n });
            return { success: true, returnData: value };
          });
          return encodeFunctionResult({ abi: ABI, functionName: 'aggregate3', result });
        },
      },
      { retryCount: 0 },
    ),
  }) as PublicClient;
  return { client, seen };
}
const wallets = Array.from({ length: 120 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}` as Hex);

test('salda 120 portfeli EVM: dwa zbiorcze zapytania zamiast setek', async () => {
  const { client, seen } = fakeNode();
  const r = (await readEvmBalances(client, wallets, TOKEN))!;
  assert.equal(r.size, 120);
  assert.deepEqual(r.get(wallets[119]!), { native: 120, token: 240 });
  assert.deepEqual(seen, ['eth_getCode', 'eth_call', 'eth_call']);
  await readEvmBalances(client, wallets, null);
  assert.deepEqual(seen.slice(3), ['eth_call', 'eth_call'], 'obecność Multicall3 sprawdzana raz');
});

test('salda EVM: sieć bez Multicall3 → null (odczyt pojedynczy), błąd RPC jest rzucany', async () => {
  const none = fakeNode({ multicall: false });
  assert.equal(await readEvmBalances(none.client, wallets, null), null);
  assert.deepEqual(none.seen, ['eth_getCode']);
  await assert.rejects(readEvmBalances(fakeNode({ fail: true }).client, wallets, null));
  assert.match(MULTICALL3, /^0x[0-9a-fA-F]{40}$/);
});

test('Jupiter: klucz przełącza na api.jup.ag i nie wycieka na obce adresy', () => {
  const lite = 'https://lite-api.jup.ag/swap/v1/';
  assert.deepEqual(jupiterEndpoint(lite, null), { base: 'https://lite-api.jup.ag/swap/v1', headers: {} });
  assert.deepEqual(jupiterEndpoint(lite, 'k'), { base: 'https://api.jup.ag/swap/v1', headers: { 'x-api-key': 'k' } });
  for (const other of ['https://moj-posrednik.example/swap/v1', 'https://jup.ag.evil.example/v1', 'https://eviljup.ag/v1', 'http://api.jup.ag/swap/v1']) {
    assert.deepEqual(jupiterEndpoint(other, 'k').headers, {}, other);
  }
});
