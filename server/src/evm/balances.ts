import { parseAbi, type Hex, type PublicClient } from 'viem';
import { ERC20_ABI } from './evmClients.ts';

// Salda wielu portfeli EVM zbiorczo przez Multicall3: przy ~120 portfelach 2–3 zapytania zamiast ~360.

/** Multicall3 ma ten sam adres na prawie każdej sieci EVM (sprawdzamy, czy kontrakt tam jest). */
export const MULTICALL3: Hex = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL_ABI = parseAbi(['function getEthBalance(address addr) view returns (uint256)']);
export const WALLETS_PER_CALL = 100;

export type EvmBalances = Map<string, { native: number; token: number | null }>;

const supported = new WeakMap<PublicClient, boolean>();

async function hasMulticall(client: PublicClient): Promise<boolean> {
  let known = supported.get(client);
  if (known === undefined) {
    const code = await client.getCode({ address: MULTICALL3 }); // błąd RPC leci dalej i nie jest zapamiętywany
    known = !!code && code !== '0x';
    supported.set(client, known);
  }
  return known;
}

/**
 * Saldo waluty natywnej i (gdy podano) tokena każdego adresu; klucz mapy = adres małymi literami.
 * null = na tej sieci nie ma Multicall3 i trzeba czytać pojedynczo. Błąd RPC jest rzucany.
 */
export async function readEvmBalances(client: PublicClient, addresses: Hex[], token: Hex | null): Promise<EvmBalances | null> {
  if (!(await hasMulticall(client))) return null;
  const out: EvmBalances = new Map();
  let decimals: number | null = null;
  // paczkami po kolei — jedno zapytanie nie może przekroczyć limitu gazu eth_call węzła
  for (let i = 0; i < addresses.length; i += WALLETS_PER_CALL) {
    const chunk = addresses.slice(i, i + WALLETS_PER_CALL);
    const contracts = [
      ...chunk.map((a) => ({ address: MULTICALL3, abi: MULTICALL_ABI, functionName: 'getEthBalance', args: [a] })),
      ...(token ? chunk.map((a) => ({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [a] })) : []),
      ...(token && decimals === null ? [{ address: token, abi: ERC20_ABI, functionName: 'decimals' }] : []),
    ];
    // batchSize 0: nie dzielić paczki na wiele zapytań (domyślnie viem tnie ją po 1 KB)
    const results = (await client.multicall({ contracts: contracts as never, multicallAddress: MULTICALL3, batchSize: 0, allowFailure: true })) as {
      status: 'success' | 'failure';
      result?: unknown;
      error?: Error;
    }[];
    if (token && decimals === null) {
      const d = results[results.length - 1]!;
      if (d.status === 'success') decimals = Number(d.result);
    }
    chunk.forEach((address, idx) => {
      const native = results[idx]!;
      if (native.status !== 'success') throw native.error ?? new Error('Multicall3: nie udało się odczytać salda');
      const bal = token ? results[chunk.length + idx]! : null;
      out.set(address.toLowerCase(), {
        native: Number(native.result as bigint) / 1e18,
        // saldo tokena jest tylko informacyjne — jego brak nie unieważnia salda waluty natywnej
        token: bal?.status === 'success' && decimals !== null ? Number(bal.result as bigint) / 10 ** decimals : null,
      });
    });
  }
  return out;
}
