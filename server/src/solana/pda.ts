import { createHash } from 'node:crypto';
import { base58Decode, base58Encode } from './base58.ts';

const P = 2n ** 255n - 19n;
const mod = (a: bigint) => ((a % P) + P) % P;
function pow(base: bigint, exp: bigint): bigint {
  let r = 1n;
  let b = mod(base);
  while (exp > 0n) {
    if (exp & 1n) r = (r * b) % P;
    b = (b * b) % P;
    exp >>= 1n;
  }
  return r;
}
const D = mod(-121665n * pow(121666n, P - 2n));

/**
 * Czy 32 bajty to punkt krzywej ed25519 (jak CompressedEdwardsY::decompress w Solanie).
 * Adres PDA musi leżeć POZA krzywą (nie ma klucza prywatnego).
 */
export function isOnCurve(bytes: Uint8Array): boolean {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]!);
  y = mod(y & ((1n << 255n) - 1n));
  const y2 = (y * y) % P;
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const x2 = (u * pow(v, P - 2n)) % P;
  return x2 === 0n || pow(x2, (P - 1n) / 2n) === 1n;
}

/** Odpowiednik PublicKey.findProgramAddressSync: adres PDA (base58) i bump. */
export function findProgramAddress(seeds: (Uint8Array | string)[], programId: string): [string, number] {
  const program = base58Decode(programId);
  const parts = seeds.map((s) => (typeof s === 'string' ? Buffer.from(s, 'utf8') : s));
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash('sha256');
    for (const p of parts) h.update(p);
    h.update(Uint8Array.of(bump));
    h.update(program);
    h.update('ProgramDerivedAddress');
    const out = h.digest();
    if (!isOnCurve(out)) return [base58Encode(out), bump];
  }
  throw new Error('Nie znaleziono adresu PDA');
}

/** Klucz publiczny jako 32 bajty. */
export function pubkeyBytes(address: string): Uint8Array {
  const b = base58Decode(address);
  if (b.length !== 32) throw new Error(`Nieprawidłowy adres: ${address}`);
  return b;
}
