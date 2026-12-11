import type { FastifyInstance } from 'fastify';
import { logger } from '../core/logger.ts';
import { RetryableError, sleep, UserError } from '../core/util.ts';
import type { Vault } from '../security/vault.ts';
import { base58Decode, base58Encode } from '../solana/base58.ts';
import { generateSolanaSecret, keypairFromSecret, parseSecretKey, type SolanaKeypair } from '../solana/keypair.ts';
import { findProgramAddress } from '../solana/pda.ts';
import type { SolanaRpc } from '../solana/rpc.ts';
import { TOKEN_PROGRAM_ID } from '../solana/tokenAccounts.ts';
import { USDC_MINT } from './fomoUsdc.ts';

// Portfel główny (master) dla cash FOMO. Cash konta FOMO to USDC na jego portfelu Solany. Zamiast przelewać BNB → USDC
// pod każdy callout osobno:
//  - „Zbierz” — całe USDC ze wszystkich portfeli Solany kont FOMO trafia na portfel główny;
//  - „Rozdziel” — USDC z portfela głównego idzie po równo na każdy portfel FOMO.
// Opłaty sieci i założenie kont USDC (rent ~0,002 SOL) płaci portfel główny — portfele FOMO nie potrzebują SOL.
// Transakcje budowane lokalnie (bez bibliotek), tak jak zamykanie kont tokena w solana/tokenAccounts.ts.

export const MASTER_SECRET = 'fomo_master_key';
const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const USDC_DECIMALS = 6;
/** opłata za podpis (5000 lamportów) × 2 podpisy z zapasem */
const FEE_LAMPORTS = 15_000;
/** rent konta tokena (165 B) */
const ATA_RENT_LAMPORTS = 2_039_280;
/** reszta po równym podziale (ułamki centa) zostaje na portfelu głównym */
const MIN_TRANSFER_RAW = 10_000n; // 0,01 USDC

interface Ix {
  programId: string;
  keys: { pubkey: string; signer: boolean; writable: boolean }[];
  data: number[];
}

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

function key32(b58: string): Uint8Array {
  const bytes = base58Decode(b58);
  if (bytes.length !== 32) throw new Error(`Nieprawidłowy klucz: ${b58}`);
  return bytes;
}

/** Transakcja legacy: pierwszy podpisujący płaci opłatę. Zwraca base64 i podpis płatnika (= id transakcji). */
export function buildTx(signers: SolanaKeypair[], instructions: Ix[], recentBlockhash: string): { base64: string; signature: string } {
  const meta = new Map<string, { signer: boolean; writable: boolean }>();
  const touch = (k: string, signer: boolean, writable: boolean) => {
    const m = meta.get(k) ?? { signer: false, writable: false };
    meta.set(k, { signer: m.signer || signer, writable: m.writable || writable });
  };
  touch(signers[0]!.address, true, true);
  for (const s of signers) touch(s.address, true, false);
  for (const ix of instructions) {
    for (const k of ix.keys) touch(k.pubkey, k.signer, k.writable);
    touch(ix.programId, false, false);
  }
  const payer = signers[0]!.address;
  const all = [...meta.entries()];
  const group = (signer: boolean, writable: boolean) => all.filter(([k, m]) => k !== payer && m.signer === signer && m.writable === writable).map(([k]) => k);
  const keys = [payer, ...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  const numSigners = 1 + group(true, true).length + group(true, false).length;
  for (const s of signers) if (keys.indexOf(s.address) >= numSigners) throw new Error('podpisujący poza nagłówkiem');
  for (const [k, m] of all) if (m.signer && !signers.some((s) => s.address === k)) throw new Error(`brak klucza do podpisu: ${k}`);

  const msg: number[] = [numSigners, group(true, false).length, group(false, false).length, ...shortVec(keys.length)];
  for (const k of keys) msg.push(...key32(k));
  msg.push(...key32(recentBlockhash));
  msg.push(...shortVec(instructions.length));
  for (const ix of instructions) {
    msg.push(keys.indexOf(ix.programId), ...shortVec(ix.keys.length), ...ix.keys.map((k) => keys.indexOf(k.pubkey)), ...shortVec(ix.data.length), ...ix.data);
  }
  const message = Uint8Array.from(msg);
  const ordered = keys.slice(0, numSigners).map((k) => signers.find((s) => s.address === k)!);
  const tx = new Uint8Array(1 + 64 * numSigners + message.length);
  tx[0] = numSigners;
  const sigs = ordered.map((s) => s.sign(message));
  sigs.forEach((sig, i) => tx.set(sig, 1 + 64 * i));
  tx.set(message, 1 + 64 * numSigners);
  return { base64: Buffer.from(tx).toString('base64'), signature: base58Encode(sigs[0]!) };
}

/** Adres konta USDC (associated token account) właściciela. */
export function usdcAta(owner: string): string {
  return findProgramAddress([key32(owner), key32(TOKEN_PROGRAM_ID), key32(USDC_MINT)], ATA_PROGRAM_ID)[0];
}

/** Założenie konta USDC właściciela, gdy go nie ma (wersja „idempotent” — istniejące konto nie jest błędem). */
function createAtaIx(payer: string, owner: string): Ix {
  return {
    programId: ATA_PROGRAM_ID,
    keys: [
      { pubkey: payer, signer: true, writable: true },
      { pubkey: usdcAta(owner), signer: false, writable: true },
      { pubkey: owner, signer: false, writable: false },
      { pubkey: USDC_MINT, signer: false, writable: false },
      { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false },
      { pubkey: TOKEN_PROGRAM_ID, signer: false, writable: false },
    ],
    data: [1],
  };
}

/** SPL TransferChecked (instrukcja 12): kwota u64 LE + liczba miejsc po przecinku. */
function transferIx(source: string, dest: string, authority: string, amount: bigint): Ix {
  const data = [12];
  for (let i = 0n; i < 8n; i++) data.push(Number((amount >> (8n * i)) & 0xffn));
  data.push(USDC_DECIMALS);
  return {
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: source, signer: false, writable: true },
      { pubkey: USDC_MINT, signer: false, writable: false },
      { pubkey: dest, signer: false, writable: true },
      { pubkey: authority, signer: true, writable: false },
    ],
    data,
  };
}

export interface FomoMasterDeps {
  vault: Vault;
  getSecret: (name: string) => string | null;
  setSecret: (name: string, ciphertext: string) => void;
  rpc: SolanaRpc;
  liveEnabled: boolean;
  /** portfele Solany kont FOMO (włączone, z kluczem) */
  fomoWallets: () => { id: number; address: string; label: string }[];
  keypairFor: (walletId: number) => SolanaKeypair;
  /** ile USDC musi mieć konto na jeden callout (dolna kwota zakupu FOMO + zapas na opłaty) */
  requiredPerWalletUsd: () => number;
  /** powód, dla którego teraz nie wolno ruszać cash (np. trwa publikacja FOMO); null = można */
  blocked?: () => string | null;
  confirmMs?: number;
  pollMs?: number;
}

export interface FomoMasterWalletRow {
  id: number;
  label: string;
  address: string;
  usdc: number | null;
}

export interface FomoMasterStatus {
  master: { address: string; sol: number | null; usdc: number | null } | null;
  wallets: FomoMasterWalletRow[];
  /** suma USDC: portfel główny + wszystkie portfele FOMO */
  totalUsdc: number;
  /** ile wypadnie na konto przy równym podziale całej sumy */
  perWalletUsdc: number;
  /** ile musi mieć konto na callout */
  requiredPerWalletUsdc: number;
  /** suma za niska, żeby każde konto FOMO miało USDC na callout */
  short: boolean;
  /** ile brakuje do sumy, która wystarczy na wszystkie konta */
  shortfallUsdc: number;
  busy: string | null;
}

export interface FomoMasterOpResult {
  done: { label: string; usdc: number; signature: string }[];
  skipped: { label: string; reason: string }[];
  failed: { label: string; error: string }[];
  message: string;
}

const usd = (raw: bigint) => Number(raw) / 10 ** USDC_DECIMALS;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class FomoMasterWallet {
  private readonly d: FomoMasterDeps;
  private busy: string | null = null;
  private cache: SolanaKeypair | null = null;

  constructor(deps: FomoMasterDeps) {
    this.d = deps;
  }

  private master(): SolanaKeypair | null {
    if (this.cache) return this.cache;
    const blob = this.d.getSecret(MASTER_SECRET);
    if (!blob) return null;
    this.cache = keypairFromSecret(parseSecretKey(this.d.vault.decrypt(blob, MASTER_SECRET)));
    return this.cache;
  }

  /** Nowy portfel główny — tylko gdy jeszcze go nie ma (nie nadpisujemy portfela, na którym mogą leżeć pieniądze). */
  generate(): { address: string } {
    if (this.d.getSecret(MASTER_SECRET)) throw new UserError('Portfel główny już istnieje — nie tworzę nowego (na obecnym mogą być środki).', 409);
    const secret = generateSolanaSecret();
    this.d.setSecret(MASTER_SECRET, this.d.vault.encrypt(base58Encode(secret), MASTER_SECRET));
    this.cache = null;
    const address = this.master()!.address;
    logger.info({ address }, 'FOMO: utworzono portfel główny (master)');
    return { address };
  }

  /** Klucz prywatny portfela głównego (import do Phantoma, wypłata) — odnotowane w logu, bez wartości. */
  reveal(): string {
    const blob = this.d.getSecret(MASTER_SECRET);
    if (!blob) throw new UserError('Portfel główny nie istnieje', 404);
    logger.warn('podgląd klucza portfela głównego FOMO');
    return this.d.vault.decrypt(blob, MASTER_SECRET);
  }

  private async usdcRaw(owner: string): Promise<bigint> {
    return (await this.d.rpc.getTokenBalance(owner, USDC_MINT)).raw;
  }

  async status(): Promise<FomoMasterStatus> {
    const m = this.master();
    const read = <T,>(p: Promise<T>) => p.catch(() => null);
    const [sol, mUsdc] = m ? await Promise.all([read(this.d.rpc.getBalanceLamports(m.address)), read(this.usdcRaw(m.address))]) : [null, null];
    const wallets: FomoMasterWalletRow[] = [];
    for (const w of this.d.fomoWallets()) {
      const raw = await read(this.usdcRaw(w.address));
      wallets.push({ id: w.id, label: w.label, address: w.address, usdc: raw === null ? null : usd(raw) });
    }
    const totalUsdc = (mUsdc === null ? 0 : usd(mUsdc)) + wallets.reduce((a, w) => a + (w.usdc ?? 0), 0);
    const n = wallets.length;
    const perWalletUsdc = n ? totalUsdc / n : 0;
    const required = this.d.requiredPerWalletUsd();
    const shortfallUsdc = Math.max(0, required * n - totalUsdc);
    return {
      master: m ? { address: m.address, sol: sol === null ? null : sol / 1e9, usdc: mUsdc === null ? null : usd(mUsdc) } : null,
      wallets,
      totalUsdc,
      perWalletUsdc,
      requiredPerWalletUsdc: required,
      short: n > 0 && shortfallUsdc > 0.005,
      shortfallUsdc,
      busy: this.busy,
    };
  }

  private async send(signers: SolanaKeypair[], ixs: Ix[]): Promise<string> {
    const { blockhash, lastValidBlockHeight } = await this.d.rpc.getLatestBlockhash();
    const { base64, signature } = buildTx(signers, ixs, blockhash);
    try {
      await this.d.rpc.sendTransaction(base64);
    } catch (err) {
      if (!(err instanceof RetryableError)) throw err; // błąd sieci: transakcja mogła dotrzeć — rozstrzyga potwierdzenie
    }
    const deadline = Date.now() + (this.d.confirmMs ?? 60_000);
    while (Date.now() < deadline) {
      await sleep(this.d.pollMs ?? 1500);
      const st = await this.d.rpc.getSignatureStatus(signature).catch(() => undefined);
      if (st === undefined) continue;
      if (st?.err) throw new Error(`sieć odrzuciła przelew: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return signature;
      if (!st) {
        const height = await this.d.rpc.getBlockHeight().catch(() => null);
        if (height !== null && height > lastValidBlockHeight) throw new Error('przelew wygasł (nie trafił do sieci)');
      }
    }
    throw new Error(`brak potwierdzenia przelewu (${signature}) — sprawdź w eksploratorze, zanim spróbujesz ponownie`);
  }

  private async run(what: string, fn: (m: SolanaKeypair) => Promise<FomoMasterOpResult>): Promise<FomoMasterOpResult> {
    if (!this.d.liveEnabled) throw new UserError('Handel prawdziwymi środkami jest wyłączony na serwerze (LIVE_TRADING_ENABLED) — przelewy niemożliwe.');
    const m = this.master();
    if (!m) throw new UserError('Najpierw wygeneruj portfel główny.');
    if (this.busy) throw new UserError(`Trwa już: ${this.busy} — poczekaj na koniec.`, 409);
    const why = this.d.blocked?.();
    if (why) throw new UserError(`Teraz nie ruszam cash FOMO: ${why}. Spróbuj za chwilę.`, 409);
    this.busy = what;
    try {
      return await fn(m);
    } finally {
      this.busy = null;
    }
  }

  private async needSol(m: SolanaKeypair, lamports: number): Promise<void> {
    const have = await this.d.rpc.getBalanceLamports(m.address);
    if (have < lamports) {
      throw new UserError(
        `Na portfelu głównym jest ${(have / 1e9).toFixed(5)} SOL, a na opłaty potrzeba ok. ${(lamports / 1e9).toFixed(5)} SOL. Doładuj portfel główny SOL-em (${m.address}).`,
      );
    }
  }

  /** Całe USDC z portfeli FOMO → portfel główny. Płatnik opłat: portfel główny. */
  collect(): Promise<FomoMasterOpResult> {
    return this.run('zbieranie USDC', async (m) => {
      const out: FomoMasterOpResult = { done: [], skipped: [], failed: [], message: '' };
      const masterAta = usdcAta(m.address);
      const masterHasAta = (await this.d.rpc.getTokenAccounts(m.address, USDC_MINT)).some((a) => a.address === masterAta);
      const wallets = this.d.fomoWallets();
      await this.needSol(m, wallets.length * FEE_LAMPORTS + (masterHasAta ? 0 : ATA_RENT_LAMPORTS));
      for (const w of wallets) {
        try {
          const accounts = (await this.d.rpc.getTokenAccounts(w.address, USDC_MINT)).filter((a) => a.amountRaw > 0n && a.programId === TOKEN_PROGRAM_ID);
          const total = accounts.reduce((a, x) => a + x.amountRaw, 0n);
          if (total <= 0n) {
            out.skipped.push({ label: w.label, reason: 'brak USDC' });
            continue;
          }
          const kp = this.d.keypairFor(w.id);
          const ixs = [createAtaIx(m.address, m.address), ...accounts.map((a) => transferIx(a.address, masterAta, kp.address, a.amountRaw))];
          const signature = await this.send([m, kp], ixs);
          out.done.push({ label: w.label, usdc: usd(total), signature });
          logger.info({ wallet: w.label, usdc: usd(total), signature }, 'FOMO master: zebrano USDC');
        } catch (err) {
          out.failed.push({ label: w.label, error: errText(err) });
          logger.warn({ wallet: w.label, err: errText(err) }, 'FOMO master: zbieranie USDC nieudane');
        }
      }
      const sum = out.done.reduce((a, x) => a + x.usdc, 0);
      out.message = `Zebrano $${sum.toFixed(2)} USDC z ${out.done.length} kont na portfel główny.${out.failed.length ? ` Nieudane: ${out.failed.length}.` : ''}`;
      return out;
    });
  }

  /** USDC z portfela głównego po równo na każdy portfel FOMO (konto USDC zakładane, gdy go nie ma). */
  distribute(): Promise<FomoMasterOpResult> {
    return this.run('rozdzielanie USDC', async (m) => {
      const out: FomoMasterOpResult = { done: [], skipped: [], failed: [], message: '' };
      const wallets = this.d.fomoWallets();
      if (!wallets.length) throw new UserError('Brak portfeli Solany kont FOMO.');
      const masterAta = usdcAta(m.address);
      const balance = await this.usdcRaw(m.address);
      const each = balance / BigInt(wallets.length);
      if (each < MIN_TRANSFER_RAW) throw new UserError(`Na portfelu głównym jest $${usd(balance).toFixed(2)} USDC — za mało, żeby rozdzielić na ${wallets.length} kont.`);
      const missing: string[] = [];
      for (const w of wallets) {
        const has = (await this.d.rpc.getTokenAccounts(w.address, USDC_MINT)).some((a) => a.address === usdcAta(w.address));
        if (!has) missing.push(w.address);
      }
      await this.needSol(m, wallets.length * FEE_LAMPORTS + missing.length * ATA_RENT_LAMPORTS);
      for (const w of wallets) {
        try {
          const signature = await this.send([m], [createAtaIx(m.address, w.address), transferIx(masterAta, usdcAta(w.address), m.address, each)]);
          out.done.push({ label: w.label, usdc: usd(each), signature });
          logger.info({ wallet: w.label, usdc: usd(each), signature }, 'FOMO master: wysłano USDC');
        } catch (err) {
          out.failed.push({ label: w.label, error: errText(err) });
          logger.warn({ wallet: w.label, err: errText(err) }, 'FOMO master: wysyłka USDC nieudana');
        }
      }
      out.message = `Rozdzielono po $${usd(each).toFixed(2)} USDC na ${out.done.length} kont.${out.failed.length ? ` Nieudane: ${out.failed.length}.` : ''}`;
      return out;
    });
  }
}

export function registerFomoMasterRoutes(app: FastifyInstance, master: FomoMasterWallet): void {
  app.get('/api/fomo-master', async () => master.status());
  app.post('/api/fomo-master/generate', async () => master.generate());
  app.post('/api/fomo-master/reveal', async () => ({ secret: master.reveal() }));
  app.post('/api/fomo-master/collect', async () => master.collect());
  app.post('/api/fomo-master/distribute', async () => master.distribute());
}
