import { encodeFunctionData, type Hex } from 'viem';

/**
 * PancakeSwap V2 Router na BNB Chain — rezerwowa droga zakupu/sprzedaży, gdy LI.FI odrzuca trasę
 * (zbyt duży price impact / brak płynności, HTTP 404 „No available quotes”, filteredOut). amountOutMin=0:
 * świadomie bez żadnej ochrony przed poślizgiem — ma przejść niezależnie od strat.
 */
export const PANCAKE_V2_ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E' as Hex;
export const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c' as Hex;

const ROUTER_ABI = [
  {
    name: 'swapExactETHForTokensSupportingFeeOnTransferTokens',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      { name: 'amountOutMin', type: 'uint256' },
      { name: 'path', type: 'address[]' },
      { name: 'to', type: 'address' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
  {
    name: 'swapExactTokensForETHSupportingFeeOnTransferTokens',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'amountOutMin', type: 'uint256' },
      { name: 'path', type: 'address[]' },
      { name: 'to', type: 'address' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
] as const;

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 120);

/** Kupno tokena za BNB wprost przez PancakeSwap, bez minimalnej ilości na wyjściu. */
export function buildDirectBuyTx(token: Hex, to: Hex): { to: Hex; data: Hex } {
  const data = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'swapExactETHForTokensSupportingFeeOnTransferTokens',
    args: [0n, [WBNB, token], to, deadline()],
  });
  return { to: PANCAKE_V2_ROUTER, data };
}

/** Sprzedaż `amountIn` tokena za BNB wprost przez PancakeSwap, bez minimalnej ilości na wyjściu. */
export function buildDirectSellTx(token: Hex, amountIn: bigint, to: Hex): { to: Hex; data: Hex } {
  const data = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'swapExactTokensForETHSupportingFeeOnTransferTokens',
    args: [amountIn, 0n, [token, WBNB], to, deadline()],
  });
  return { to: PANCAKE_V2_ROUTER, data };
}
