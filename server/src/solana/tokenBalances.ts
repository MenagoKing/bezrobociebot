import { createHash } from 'node:crypto';
import { base58Decode, base58Encode } from './base58.ts';
import type { SolanaRpc } from './rpc.ts';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from './tokenAccounts.ts';

/**
 * Salda tokena wielu portfeli naraz, bez zapytania na portfel: adres konta tokena (ATA) każdego portfela liczymy
 * lokalnie (PDA), a stan kont czytamy jednym `getMultipleAccounts` na 100 portfeli. Wcześniej był to osobny
 * `getTokenAccountsByOwner` dla każdego portfela (przy 120 portfelach ~2 zapytania/s bez przerwy).
 * Konta tokena spoza ATA (rzadkie — swapy Jupitera i zakupy na pump.fun używają ATA) nie są tu liczone; sprzedaż i tak
 * czyta pełne saldo sama, tuż przed transakcją.
 */
export const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

// --- ed25519: czy 32 bajty to punkt na krzywej (PDA musi być POZA krzywą) ---
const P = 2n ** 255n - 19n;
const mod = (a: bigint) => ((a % P) + P) % P;
function pow(b: bigint, e: bigint): bigint {
  let r = 1n;
  let x = mod(b);
  for (let k = e; k > 0n; k >>= 1n) {
    if (k & 1n) r = (r * x) % P;
    x = (x * x) % P;
  }
  return r;
}
const D = mod(-121665n * pow(121666n, P - 2n));

/** Jak `CompressedEdwardsY::decompress().is_some()` w Solanie: y z bajtów (bez bitu znaku), x² = (y²−1)/(d·y²+1) musi być resztą kwadratową. */
export function isOnCurve(bytes: Uint8Array): boolean {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i]! & 0x7f : bytes[i]!);
  y = mod(y);
  const y2 = (y * y) % P;
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  if (u === 0n) return true;
  const x2 = (u * pow(v, P - 2n)) % P;
  return pow(x2, (P - 1n) / 2n) === 1n;
}

const PDA_MARKER = Buffer.from('ProgramDerivedAddress');

/** `Pubkey::find_program_address`: najwyższy „bump”, dla którego adres wypada poza krzywą. */
export function findProgramAddress(seeds: Uint8Array[], programId: string): string {
  const program = base58Decode(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash('sha256');
    for (const s of seeds) h.update(s);
    h.update(Uint8Array.of(bump)).update(program).update(PDA_MARKER);
    const addr = h.digest();
    if (!isOnCurve(addr)) return base58Encode(addr);
  }
  throw new Error('Nie da się wyznaczyć adresu PDA');
}

/** Wyliczone adresy ATA (stałe dla portfela i minta) — odczyt co minutę nie liczy ich od nowa. */
const ataCache = new Map<string, string>();
const ATA_CACHE_MAX = 20_000;

/** Adres konta tokena (ATA) portfela dla danego minta i programu tokena (SPL Token albo Token-2022). */
export function associatedTokenAddress(owner: string, mint: string, tokenProgram: string): string {
  const key = `${owner}:${mint}:${tokenProgram}`;
  let ata = ataCache.get(key);
  if (!ata) {
    ata = findProgramAddress([base58Decode(owner), base58Decode(tokenProgram), base58Decode(mint)], ASSOCIATED_TOKEN_PROGRAM_ID);
    if (ataCache.size >= ATA_CACHE_MAX) ataCache.clear();
    ataCache.set(key, ata);
  }
  return ata;
}

export interface MintInfo {
  mint: string;
  program: string;
  decimals: number;
}

/** Program tokena i liczba miejsc po przecinku — z konta minta (jedno zapytanie; wynik warto zapamiętać). */
export async function readMintInfo(rpc: SolanaRpc, mint: string): Promise<MintInfo> {
  const [acc] = await rpc.getMultipleAccountsRaw([mint]);
  if (!acc) throw new Error(`Nie ma konta minta ${mint}`);
  if (acc.owner !== TOKEN_PROGRAM_ID && acc.owner !== TOKEN_2022_PROGRAM_ID) throw new Error(`To nie jest mint tokena SPL (właściciel ${acc.owner})`);
  if (acc.data.length < 45) throw new Error('Za krótkie dane minta');
  // układ minta: mint_authority (4+32), supply (8), decimals (1)
  return { mint, program: acc.owner, decimals: acc.data[44]! };
}

/**
 * Saldo tokena (w jednostkach „ui”) dla każdego portfela z listy: brak konta tokena = 0. Konto, które nie pasuje
 * (inny mint albo właściciel — nie powinno się zdarzyć dla ATA), też liczy się jako 0.
 */
export async function readTokenBalances(rpc: SolanaRpc, owners: string[], info: MintInfo): Promise<Map<string, number>> {
  const atas = owners.map((o) => associatedTokenAddress(o, info.mint, info.program));
  const accounts = await rpc.getMultipleAccountsRaw(atas);
  const mintBytes = Buffer.from(base58Decode(info.mint));
  const out = new Map<string, number>();
  owners.forEach((owner, i) => {
    const acc = accounts[i];
    let raw = 0n;
    if (acc && acc.owner === info.program && acc.data.length >= 72) {
      const sameMint = acc.data.subarray(0, 32).equals(mintBytes);
      const sameOwner = acc.data.subarray(32, 64).equals(Buffer.from(base58Decode(owner)));
      // układ konta tokena: mint (32), właściciel (32), saldo u64 LE (8) — tak samo w SPL Token i Token-2022
      if (sameMint && sameOwner) raw = acc.data.readBigUInt64LE(64);
    }
    out.set(owner, Number(raw) / 10 ** info.decimals);
  });
  return out;
}
