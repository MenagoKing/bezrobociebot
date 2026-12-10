import { RetryableError, sleep } from '../core/util.ts';
import { base58Decode, base58Encode } from './base58.ts';
import type { SolanaKeypair } from './keypair.ts';
import type { SolanaRpc } from './rpc.ts';

export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
/** Numer instrukcji CloseAccount — taki sam w SPL Token i Token-2022. */
const CLOSE_ACCOUNT = 9;

function shortVec(n: number): number[] {
  const out: number[] = [];
  let v = n;
  for (;;) {
    const byte = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

function key32(b58: string, what: string): Uint8Array {
  const bytes = base58Decode(b58);
  if (bytes.length !== 32) throw new Error(`Nieprawidłowy ${what}: ${b58}`);
  return bytes;
}

/**
 * Transakcja (legacy) zamykająca puste konta tokena właściciela: rent wraca na portfel właściciela, który jest
 * jedynym podpisującym i płatnikiem. Budowana lokalnie, bez zewnętrznych bibliotek i bez udziału agregatora.
 */
export function buildCloseAccountsTx(p: {
  owner: SolanaKeypair;
  accounts: { address: string; programId: string }[];
  recentBlockhash: string;
}): { base64: string; signature: string } {
  if (!p.accounts.length) throw new Error('Brak kont do zamknięcia');
  for (const a of p.accounts) {
    if (a.programId !== TOKEN_PROGRAM_ID && a.programId !== TOKEN_2022_PROGRAM_ID) throw new Error(`Konto ${a.address} nie należy do programu tokenów`);
    if (a.address === p.owner.address) throw new Error('Konto tokena nie może być portfelem właściciela');
  }
  const programs = [...new Set(p.accounts.map((a) => a.programId))];
  // kolejność kluczy: podpisujący zapisywalny (właściciel) → zapisywalne bez podpisu (konta) → tylko do odczytu (programy)
  const keys = [p.owner.address, ...p.accounts.map((a) => a.address), ...programs];
  if (new Set(keys).size !== keys.length) throw new Error('Powtórzone konto w transakcji');

  const message: number[] = [1, 0, programs.length, ...shortVec(keys.length)];
  for (const k of keys) message.push(...key32(k, 'klucz konta'));
  message.push(...key32(p.recentBlockhash, 'blockhash'));
  message.push(...shortVec(p.accounts.length));
  p.accounts.forEach((a, i) => {
    // CloseAccount: [konto (w), odbiorca rentu (w), właściciel (signer)]
    message.push(keys.indexOf(a.programId), ...shortVec(3), 1 + i, 0, 0, ...shortVec(1), CLOSE_ACCOUNT);
  });

  const msg = Uint8Array.from(message);
  const signature = p.owner.sign(msg);
  const tx = new Uint8Array(1 + 64 + msg.length);
  tx[0] = 1;
  tx.set(signature, 1);
  tx.set(msg, 65);
  return { base64: Buffer.from(tx).toString('base64'), signature: base58Encode(signature) };
}

/**
 * Zamyka puste konta tokena `mint` na portfelu i zwraca odzyskany rent. Konta z niezerowym saldem są pomijane
 * (program tokenów i tak by ich nie zamknął). Rzuca błąd, gdy transakcja nie zostanie potwierdzona.
 */
export async function closeEmptyTokenAccounts(
  rpc: SolanaRpc,
  owner: SolanaKeypair,
  mint: string,
  opts: { confirmMs?: number; pollMs?: number } = {},
): Promise<{ closed: number; reclaimedSol: number; signature: string | null }> {
  const empty = (await rpc.getTokenAccounts(owner.address, mint)).filter((a) => a.amountRaw === 0n);
  if (!empty.length) return { closed: 0, reclaimedSol: 0, signature: null };
  const { blockhash, lastValidBlockHeight } = await rpc.getLatestBlockhash();
  const { base64, signature } = buildCloseAccountsTx({ owner, accounts: empty, recentBlockhash: blockhash });
  try {
    await rpc.sendTransaction(base64);
  } catch (err) {
    if (!(err instanceof RetryableError)) throw err; // błąd sieci: transakcja mogła dotrzeć — rozstrzyga potwierdzenie
  }
  const deadline = Date.now() + (opts.confirmMs ?? 60_000);
  while (Date.now() < deadline) {
    await sleep(opts.pollMs ?? 1500);
    const status = await rpc.getSignatureStatus(signature).catch(() => undefined);
    if (status === undefined) continue; // błąd RPC — nie wnioskujemy z niego o wyniku
    if (status?.err) throw new Error(`Zamknięcie kont tokena odrzucone przez sieć: ${JSON.stringify(status.err)}`);
    if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
      return { closed: empty.length, reclaimedSol: empty.reduce((a, e) => a + e.lamports, 0) / 1e9, signature };
    }
    if (!status) {
      const height = await rpc.getBlockHeight().catch(() => null);
      if (height !== null && height > lastValidBlockHeight) throw new Error('Transakcja zamknięcia kont tokena wygasła');
    }
  }
  throw new Error(`Brak potwierdzenia zamknięcia kont tokena (${signature})`);
}
