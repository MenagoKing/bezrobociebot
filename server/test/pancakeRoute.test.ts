import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { decodeFunctionData, keccak256, parseAbi, zeroAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { ChainRegistry } from '../src/chains/chainRegistry.ts';
import type { SettingsService } from '../src/config/settingsService.ts';
import { PANCAKE_V2_ROUTER } from '../src/evm/directSwap.ts';
import type { EvmClients } from '../src/evm/evmClients.ts';
import type { LifiQuote } from '../src/evm/lifi.ts';
import {
  PANCAKE_V3_ROUTER,
  V3_ROUTER_ABI,
  WBNB,
  bestPancakeQuote,
  buildPancakeSwap,
  clearPancakePoolCache,
  impactPct,
  minOut,
  type PancakeQuote,
  type PancakeReader,
} from '../src/evm/pancake.ts';
import { EvmExecutor } from '../src/execution/evmExecutor.ts';

// Wymiana na BNB Chain wprost przez PancakeSwap V2/V3 zamiast LI.FI — atrapa sieci, bez prawdziwych transakcji.

const TOKEN = '0x1111111111111111111111111111111111111111' as Hex;
const LIFI = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE' as Hex;
const account = privateKeyToAccount('0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318');
const POOL = '0x00000000000000000000000000000000000000aa';
const E18 = 10n ** 18n;

const V2_ABI = parseAbi([
  'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
]);
const ERC20 = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

beforeEach(() => clearPancakePoolCache());

/** wycena liniowa z „głębokością”: im większa kwota względem `depth`, tym gorszy kurs (jak w prawdziwej puli) */
const curve = (rate: bigint, depth: bigint) => (amountIn: bigint) => (amountIn * rate * depth) / (depth + amountIn) / 1000n;

type Quoter = (amountIn: bigint) => bigint;
function reader(q: { v2?: Quoter; v3?: Record<number, Quoter> }, calls: string[] = []): PancakeReader {
  return {
    readContract: async ({ functionName, args }) => {
      calls.push(functionName);
      if (functionName === 'getPair') return q.v2 ? POOL : zeroAddress;
      if (functionName === 'getPool') return q.v3?.[Number(args![2])] ? POOL : zeroAddress;
      if (functionName === 'getAmountsOut') return [args![0], q.v2!(args![0] as bigint)];
      throw new Error(`nieznane: ${functionName}`);
    },
    simulateContract: async ({ functionName, args }) => {
      calls.push(functionName);
      const p = args![0] as { amountIn: bigint; fee: number };
      return { result: [q.v3![p.fee]!(p.amountIn), 0n, 0, 0n] };
    },
  };
}

test('najlepsza pula: V2 i V3 z różnymi opłatami — wybiera największą ilość na wyjściu, liczy wpływ na cenę', async () => {
  const r = reader({ v2: curve(900n, 1000n * E18), v3: { 2500: curve(990n, 1000n * E18), 10000: curve(950n, 1000n * E18) } });
  const q = await bestPancakeQuote(r, WBNB, TOKEN, E18);
  assert.deepEqual(q?.route, { kind: 'v3', fee: 2500 });
  assert.ok(q!.impactPct < 0.2, `mały wpływ przy głębokiej puli (${q!.impactPct})`);

  const shallow = await bestPancakeQuote(reader({ v2: curve(900n, E18) }), WBNB, TOKEN, E18);
  assert.deepEqual(shallow?.route, { kind: 'v2' });
  assert.ok(shallow!.impactPct > 40, `duży wpływ przy płytkiej puli (${shallow!.impactPct})`);

  assert.equal(await bestPancakeQuote(reader({}), WBNB, TOKEN, E18), null, 'brak pul');
});

test('pule tokena w pamięci 10 min (mniej zapytań RPC na transakcję)', async () => {
  const calls: string[] = [];
  const r = reader({ v2: curve(900n, 1000n * E18) }, calls);
  await bestPancakeQuote(r, WBNB, TOKEN, E18, 0);
  await bestPancakeQuote(r, TOKEN, WBNB, E18, 60_000);
  assert.equal(calls.filter((c) => c === 'getPair').length, 1);
  await bestPancakeQuote(r, WBNB, TOKEN, E18, 11 * 60_000);
  assert.equal(calls.filter((c) => c === 'getPair').length, 2);
});

test('wpływ na cenę i minimum na wyjściu', () => {
  assert.equal(impactPct(1000n, 1000n, 1n, 1n), 0);
  assert.equal(Math.round(impactPct(1000n, 900n, 10n, 10n)), 10);
  assert.equal(impactPct(1000n, 900n, 10n, 0n), 100);
  assert.equal(minOut(10_000n, 200), 9_800n);
  assert.equal(minOut(10_000n, 0), 10_000n);
});

test('transakcje: V2 kupno/sprzedaż, V3 kupno (BNB w wartości) i sprzedaż (multicall z rozpakowaniem WBNB)', () => {
  const to = account.address;
  const buyQ = (route: PancakeQuote['route']): PancakeQuote => ({ route, tokenIn: WBNB, tokenOut: TOKEN, amountIn: 5n, amountOut: 100n, impactPct: 0 });
  const sellQ = (route: PancakeQuote['route']): PancakeQuote => ({ route, tokenIn: TOKEN, tokenOut: WBNB, amountIn: 100n, amountOut: 5n, impactPct: 0 });

  const v2buy = buildPancakeSwap(buyQ({ kind: 'v2' }), { to, minOut: 98n, nativeIn: true, nativeOut: false, now: 0 });
  assert.equal(v2buy.to, PANCAKE_V2_ROUTER);
  assert.equal(v2buy.value, 5n);
  assert.equal(v2buy.spender, null);
  const d1 = decodeFunctionData({ abi: V2_ABI, data: v2buy.data });
  assert.equal(d1.functionName, 'swapExactETHForTokensSupportingFeeOnTransferTokens');
  assert.deepEqual(d1.args, [98n, [WBNB, TOKEN], to, 120n]);

  const v2sell = buildPancakeSwap(sellQ({ kind: 'v2' }), { to, minOut: 4n, nativeIn: false, nativeOut: true, now: 0 });
  assert.equal(v2sell.spender, PANCAKE_V2_ROUTER);
  assert.equal(v2sell.value, 0n);
  assert.deepEqual(decodeFunctionData({ abi: V2_ABI, data: v2sell.data }).args, [100n, 4n, [TOKEN, WBNB], to, 120n]);

  const v3buy = buildPancakeSwap(buyQ({ kind: 'v3', fee: 2500 }), { to, minOut: 98n, nativeIn: true, nativeOut: false, now: 0 });
  assert.equal(v3buy.to, PANCAKE_V3_ROUTER);
  assert.equal(v3buy.value, 5n);
  const d3 = decodeFunctionData({ abi: V3_ROUTER_ABI, data: v3buy.data });
  assert.equal(d3.functionName, 'exactInputSingle');
  assert.deepEqual(d3.args[0], { tokenIn: WBNB, tokenOut: TOKEN, fee: 2500, recipient: to, deadline: 120n, amountIn: 5n, amountOutMinimum: 98n, sqrtPriceLimitX96: 0n });

  const v3sell = buildPancakeSwap(sellQ({ kind: 'v3', fee: 500 }), { to, minOut: 4n, nativeIn: false, nativeOut: true, now: 0 });
  assert.equal(v3sell.spender, PANCAKE_V3_ROUTER);
  const mc = decodeFunctionData({ abi: V3_ROUTER_ABI, data: v3sell.data });
  assert.equal(mc.functionName, 'multicall');
  const [swap, unwrap] = (mc.args[0] as Hex[]).map((x) => decodeFunctionData({ abi: V3_ROUTER_ABI, data: x }));
  assert.equal(swap!.functionName, 'exactInputSingle');
  assert.equal((swap!.args[0] as { recipient: string }).recipient, zeroAddress, 'WBNB najpierw na router');
  assert.equal((swap!.args[0] as { amountOutMinimum: bigint }).amountOutMinimum, 4n);
  assert.deepEqual(unwrap!.args, [4n, to], 'rozpakowanie do portfela, z tym samym minimum');

  assert.throws(() => buildPancakeSwap(sellQ({ kind: 'v2' }), { to, minOut: 1n, nativeIn: true, nativeOut: false }), /od WBNB/);
});

// --- w wykonawcy EVM ---

interface Sent {
  to: string;
  data: Hex;
  value: bigint;
}

function fakeBsc(o: { v2?: Quoter; v3?: Record<number, Quoter>; simRevert?: boolean; lifi?: (p: { fromToken: string; amount: bigint }) => LifiQuote; directDex?: boolean; chainId?: number }) {
  const r = reader({ v2: o.v2, v3: o.v3 });
  const state = { native: 10n * E18, token: 0n, allowance: new Map<string, bigint>(), sent: [] as Sent[], simulated: 0, lifiCalls: 0, snap: { native: 0n, token: 0n } };
  const pub = {
    readContract: async (a: { address: string; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
      if (a.functionName === 'balanceOf') return a.blockNumber === 9n ? state.snap.token : state.token;
      if (a.functionName === 'decimals') return 18;
      if (a.functionName === 'allowance') return state.allowance.get(String(a.args![1]).toLowerCase()) ?? 0n;
      return r.readContract(a as Parameters<PancakeReader['readContract']>[0]);
    },
    simulateContract: r.simulateContract,
    call: async () => {
      state.simulated++;
      if (o.simRevert) throw new Error('execution reverted: Pancake: INSUFFICIENT_OUTPUT_AMOUNT');
      return { data: '0x' };
    },
    getBalance: async (a: { blockNumber?: bigint }) => (a.blockNumber === 9n ? state.snap.native : state.native),
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ status: 'success', blockNumber: 10n, gasUsed: 100_000n, effectiveGasPrice: 1n, transactionHash: hash }),
  };
  const wallet = {
    prepareTransactionRequest: async (req: Record<string, unknown>) => ({ to: req.to, data: req.data, value: req.value, nonce: 1, gas: 200_000n }),
    signTransaction: async (req: { to: string; data: Hex; value: bigint }) => {
      state.sent.push({ to: req.to, data: req.data, value: req.value });
      return `0x${(state.sent.length).toString(16).padStart(4, '0')}` as Hex;
    },
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      const tx = state.sent[state.sent.length - 1]!;
      state.snap = { native: state.native, token: state.token };
      if (tx.to.toLowerCase() === TOKEN.toLowerCase()) {
        const { args } = decodeFunctionData({ abi: ERC20, data: tx.data });
        state.allowance.set(String(args[0]).toLowerCase(), args[1]);
      } else if (tx.value > 0n) {
        state.native -= tx.value + 100_000n;
        state.token += 1000n * E18;
      } else {
        state.token = 0n;
        state.native += E18 / 10n - 100_000n;
      }
      return keccak256(serializedTransaction);
    },
  };
  const clients = { public: () => pub, wallet: () => wallet, chain: () => ({ id: o.chainId ?? 56 }) } as unknown as EvmClients;
  const registry = { evm: () => ({ chainId: o.chainId ?? 56, routerAllowlist: [LIFI] }) } as unknown as ChainRegistry;
  const settings = { get: () => ({ evm: { lifiBaseUrl: 'https://li.quest/v1', directDex: o.directDex ?? true }, trading: { slippageBps: 200 } }) } as unknown as SettingsService;
  const lifiQuote = async (_base: string, _key: string | null, p: { fromToken: string; amount: bigint }): Promise<LifiQuote> => {
    state.lifiCalls++;
    if (!o.lifi) throw new Error('LI.FI: brak dostępnej trasy wymiany dla tego tokena');
    return o.lifi(p);
  };
  const ex = new EvmExecutor({ registry, clients, settings, getAccount: () => account, lifiApiKey: () => null, lifiQuote, timing: { receiptMs: 10, cancelWaitMs: 100, pollMs: 10 } });
  return { ex, state };
}

const lifiQuoteFor = (out: bigint) => (p: { fromToken: string; amount: bigint }): LifiQuote => ({
  tool: 'pancakeswap',
  estimate: { toAmount: out.toString(), toAmountMin: ((out * 98n) / 100n).toString(), approvalAddress: LIFI },
  transactionRequest: { to: LIFI, data: '0xabcdef', value: p.fromToken === zeroAddress ? p.amount.toString() : '0', chainId: 56, from: account.address },
});

const execCtx = { session: {} as never, token: { address: TOKEN, chain: 'bsc' } as never, walletId: 1, firstBuyOnWallet: false };
const hooks = { onSubmitted: () => {} };

test('kupno: głęboka pula V3 → wprost przez PancakeSwap, LI.FI nie jest pytany, minimum = wycena −2%', async () => {
  const { ex, state } = fakeBsc({ v3: { 2500: curve(1000n, 1000n * E18) }, lifi: lifiQuoteFor(10n ** 30n) });
  await ex.buy(execCtx, 0.01, hooks);
  assert.equal(state.lifiCalls, 0);
  assert.equal(state.simulated, 1, 'symulacja przed wysłaniem');
  const tx = state.sent[0]!;
  assert.equal(tx.to, PANCAKE_V3_ROUTER);
  assert.equal(tx.value, E18 / 100n);
  const p = decodeFunctionData({ abi: V3_ROUTER_ABI, data: tx.data }).args[0] as { amountOutMinimum: bigint };
  const quote = curve(1000n, 1000n * E18)(E18 / 100n);
  assert.equal(p.amountOutMinimum, (quote * 9800n) / 10_000n);
});

test('kupno: płytka pula i lepsza wycena LI.FI → LI.FI; płytka pula i gorsza LI.FI → PancakeSwap', async () => {
  const shallow = curve(1000n, E18 / 10n); // 0,01 BNB przy głębokości 0,1 → ~9% wpływu
  const directOut = shallow(E18 / 100n);
  const better = fakeBsc({ v2: shallow, lifi: lifiQuoteFor(directOut * 2n) });
  await better.ex.buy(execCtx, 0.01, hooks);
  assert.equal(better.state.lifiCalls, 1);
  assert.equal(better.state.sent[0]!.to, LIFI);
  assert.equal(better.state.simulated, 0, 'trasy LI.FI nie symulujemy (jak dotąd)');

  const worse = fakeBsc({ v2: shallow, lifi: lifiQuoteFor(directOut / 2n) });
  await worse.ex.buy(execCtx, 0.01, hooks);
  assert.equal(worse.state.sent[0]!.to, PANCAKE_V2_ROUTER);
});

test('kupno: symulacja wymiany wprost odrzucona (np. podatek tokena) → LI.FI', async () => {
  const { ex, state } = fakeBsc({ v2: curve(1000n, 1000n * E18), simRevert: true, lifi: lifiQuoteFor(1000n) });
  await ex.buy(execCtx, 0.01, hooks);
  assert.equal(state.simulated, 1);
  assert.equal(state.lifiCalls, 1);
  assert.equal(state.sent.length, 1, 'wysłana tylko transakcja LI.FI');
  assert.equal(state.sent[0]!.to, LIFI);
});

test('sprzedaż: pula V2 → zgoda dokładnie na sprzedawaną ilość dla routera PancakeSwap, potem swap z minimum', async () => {
  const { ex, state } = fakeBsc({ v2: curve(1000n, 1000n * E18), lifi: lifiQuoteFor(1n) });
  state.token = 5n * E18;
  await ex.sellRaw(1, 'bsc', TOKEN, 5n * E18);
  assert.equal(state.lifiCalls, 0);
  assert.equal(state.sent.length, 2);
  const approve = decodeFunctionData({ abi: ERC20, data: state.sent[0]!.data });
  assert.deepEqual(approve.args, [PANCAKE_V2_ROUTER, 5n * E18]);
  const swap = decodeFunctionData({ abi: V2_ABI, data: state.sent[1]!.data });
  assert.equal(swap.functionName, 'swapExactTokensForETHSupportingFeeOnTransferTokens');
  assert.ok((swap.args[1] as bigint) > 0n, 'minimum na wyjściu > 0');
});

test('sprzedaż: symulacja odrzucona → LI.FI z własną zgodą (inny kontrakt)', async () => {
  const { ex, state } = fakeBsc({ v2: curve(1000n, 1000n * E18), simRevert: true, lifi: lifiQuoteFor(10n) });
  state.token = 5n * E18;
  await ex.sellRaw(1, 'bsc', TOKEN, 5n * E18);
  const approvals = state.sent.filter((t) => t.to === TOKEN).map((t) => decodeFunctionData({ abi: ERC20, data: t.data }).args[0]);
  assert.deepEqual(approvals, [PANCAKE_V2_ROUTER, LIFI]);
  assert.equal(state.sent[state.sent.length - 1]!.to, LIFI);
});

test('brak pul PancakeSwap → LI.FI; LI.FI bez trasy → rezerwa jak dotąd (V2 bez minimum)', async () => {
  const a = fakeBsc({ lifi: lifiQuoteFor(1000n) });
  await a.ex.buy(execCtx, 0.01, hooks);
  assert.equal(a.state.sent[0]!.to, LIFI);

  const b = fakeBsc({});
  await b.ex.buy(execCtx, 0.01, hooks);
  const d = decodeFunctionData({ abi: V2_ABI, data: b.state.sent[0]!.data });
  assert.equal(d.functionName, 'swapExactETHForTokensSupportingFeeOnTransferTokens');
  assert.equal(d.args[0], 0n);
});

test('wyłączone w ustawieniach albo inna sieć niż BNB Chain → tylko LI.FI', async () => {
  const off = fakeBsc({ v2: curve(1000n, 1000n * E18), lifi: lifiQuoteFor(1000n), directDex: false });
  await off.ex.buy(execCtx, 0.01, hooks);
  assert.equal(off.state.sent[0]!.to, LIFI);

  const base = fakeBsc({ v2: curve(1000n, 1000n * E18), lifi: (p) => ({ ...lifiQuoteFor(1000n)(p), transactionRequest: { ...lifiQuoteFor(1000n)(p).transactionRequest, chainId: 8453 } }), chainId: 8453 });
  await base.ex.buy({ ...execCtx, token: { address: TOKEN, chain: 'base' } as never }, 0.01, hooks);
  assert.equal(base.state.sent[0]!.to, LIFI);
});
