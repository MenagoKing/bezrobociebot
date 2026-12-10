import type { SolanaRpc } from '../solana/rpc.ts';
import { findProgramAddress, pubkeyBytes } from '../solana/pda.ts';

export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const METAPLEX_PROGRAM = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';

export interface PumpCurveState {
  curve: string;
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
  decimals: number;
  /** cena 1 tokena w SOL */
  priceSol: number;
  /** płynność w SOL liczona jak w AMM: 2 × realne SOL na krzywej */
  liquiditySol: number;
  /** podaż w jednostkach tokena (z uwzględnieniem miejsc po przecinku) */
  supply: number;
}

export function bondingCurveAddress(mint: string): string {
  return findProgramAddress(['bonding-curve', pubkeyBytes(mint)], PUMP_PROGRAM)[0];
}

function metadataAddress(mint: string): string {
  return findProgramAddress(['metadata', pubkeyBytes(METAPLEX_PROGRAM), pubkeyBytes(mint)], METAPLEX_PROGRAM)[0];
}

/**
 * Dane konta BondingCurve programu pump.fun (Anchor): 8 B dyskryminatora, 5 × u64 (rezerwy wirtualne/realne
 * tokena i SOL, podaż), bool complete. Zwraca null, gdy dane są za krótkie.
 */
export function parseBondingCurve(data: Buffer, decimals = 6): Omit<PumpCurveState, 'curve'> | null {
  if (data.length < 49) return null;
  const vToken = data.readBigUInt64LE(8);
  const vSol = data.readBigUInt64LE(16);
  const rToken = data.readBigUInt64LE(24);
  const rSol = data.readBigUInt64LE(32);
  const total = data.readBigUInt64LE(40);
  const complete = data[48] === 1;
  const tokens = Number(vToken) / 10 ** decimals;
  const priceSol = tokens > 0 ? Number(vSol) / 1e9 / tokens : 0;
  const realSol = Number(rSol) / 1e9;
  return {
    virtualTokenReserves: vToken,
    virtualSolReserves: vSol,
    realTokenReserves: rToken,
    realSolReserves: rSol,
    tokenTotalSupply: total,
    complete,
    decimals,
    priceSol,
    liquiditySol: 2 * Math.max(0, realSol),
    supply: Number(total) / 10 ** decimals,
  };
}

/** Nazwa i symbol z konta metadanych Metaplex (borsh: key, update_authority, mint, name, symbol). */
export function parseMetaplexMetadata(data: Buffer): { name: string; symbol: string } | null {
  try {
    let o = 1 + 32 + 32;
    const read = () => {
      const len = data.readUInt32LE(o);
      o += 4;
      const s = data.subarray(o, o + len).toString('utf8').replace(/\0+$/, '').trim();
      o += len;
      return s;
    };
    const name = read();
    const symbol = read();
    return { name, symbol };
  } catch {
    return null;
  }
}

/**
 * Odczyt krzywej bondingowej pump.fun prosto z Solany (RPC) — dla świeżych tokenów, których
 * DexScreener jeszcze nie zaindeksował. Zwraca null, gdy token nie jest na krzywej pump.fun.
 */
export class PumpCurveReader {
  private rpc: SolanaRpc;
  private curveCache = new Map<string, string>();

  constructor(rpc: SolanaRpc) {
    this.rpc = rpc;
  }

  curveFor(mint: string): string {
    let c = this.curveCache.get(mint);
    if (!c) {
      c = bondingCurveAddress(mint);
      this.curveCache.set(mint, c);
    }
    return c;
  }

  async read(mint: string): Promise<PumpCurveState | null> {
    const curve = this.curveFor(mint);
    const [acc, mintAcc] = await this.rpc.getMultipleAccountsRaw([curve, mint]);
    if (!acc || acc.owner !== PUMP_PROGRAM) return null;
    // układ konta mint (SPL Token i Token-2022): decimals na bajcie 44
    const decimals = mintAcc && mintAcc.data.length > 44 ? mintAcc.data[44]! : 6;
    const parsed = parseBondingCurve(acc.data, decimals);
    return parsed ? { curve, ...parsed } : null;
  }

  /** Nazwa i symbol: Metaplex, a gdy go nie ma — rozszerzenie metadanych Token-2022 w koncie mint. */
  async metadata(mint: string): Promise<{ name: string; symbol: string } | null> {
    try {
      const [meta] = await this.rpc.getMultipleAccountsRaw([metadataAddress(mint)]);
      const m = meta ? parseMetaplexMetadata(meta.data) : null;
      if (m?.symbol) return m;
    } catch {
      /* spróbujemy Token-2022 */
    }
    try {
      const r = await this.rpc.call<{
        value: { data: { parsed?: { info?: { extensions?: { extension: string; state?: { name?: string; symbol?: string } }[] } } } } | null;
      }>('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      const ext = r.value?.data?.parsed?.info?.extensions?.find((e) => e.extension === 'tokenMetadata')?.state;
      if (ext?.symbol) return { name: ext.name ?? ext.symbol, symbol: ext.symbol };
    } catch {
      /* brak metadanych */
    }
    return null;
  }
}
