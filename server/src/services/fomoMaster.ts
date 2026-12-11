import type { FastifyInstance } from 'fastify';
import { logger } from '../core/logger.ts';
import { RetryableError, sleep, UserError } from '../core/util.ts';
import type { Vault } from '../security/vault.ts';
import { base58Decode, base58Encode } from '../solana/base58.ts';
import { generateSolanaSecret, keypairFromSecret, parseSecretKey, type SolanaKeypair } from '../solana/keypair.ts';
import { findProgramAddress } from '../solana/pda.ts';
import type { SolanaRpc } from '../solana/rpc.ts';
import { TOKEN_PROGRAM_ID } from '../solana/tokenAccounts.ts';
import type { FomoMasterOpResult, FomoMasterStatus, FomoMasterWalletRow } from '../../../shared/fomoMaster.ts';
import { USDC_MINT } from './fomoUsdc.ts';

// Portfel główny (master) Solany dla kont FOMO. Cash konta FOMO to USDC na jego portfelu Solany, a SOL na tym samym
// portfelu bot zamienia na USDC pod zakup (fomoUsdc.fundBuy). Jeden mechanizm dla obu walut:
//  - „Zbierz” — USDC i SOL ze wszystkich portfeli Solany kont FOMO na portfel główny (na koncie zostaje zapas SOL);
//  - „Rozdziel” — USDC i SOL z portfela głównego po równo na każdy portfel FOMO.
// Opłaty sieci i założenie kont USDC (rent ~0,002 SOL) płaci portfel główny. Odpowiednik na BNB: fomoMasterBnb.ts.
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
/** zapas SOL zostawiany na koncie FOMO przy zbieraniu (własne opłaty konta) — powyżej minimum rentu konta */
const WALLET_KEEP_LAMPORTS = 5_000_000n; // 0,005 SOL
/** zapas SOL zostawiany na portfelu głównym przy podziale (opłaty kolejnych operacji) */
const MASTER_KEEP_LAMPORTS = 10_000_000n; // 0,01 SOL
/** mniejszych kwot SOL nie przelewamy (opłata zjadłaby sens, a puste konto wymaga min. rentu) */
const MIN_SOL_TRANSFER = 1_000_000n; // 0,001 SOL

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

/** System Program Transfer (instrukcja 2): przelew SOL. */
function solTransferIx(from: string, to: string, lamports: bigint): Ix {
  const data = [2, 0, 0, 0];
  for (let i = 0n; i < 8n; i++) data.push(Number((lamports >> (8n * i)) & 0xffn));
  return {
    programId: SYSTEM_PROGRAM_ID,
    keys: [
      { pubkey: from, signer: true, writable: true },
      { pubkey: to, signer: false, writable: true },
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
  /** kurs SOL w USD (0 = nieznany) */
  solUsd: () => number;
  /** ile musi mieć konto na jeden callout w USD (dolna kwota zakupu FOMO + zapas na opłaty) */
  requiredPerWalletUsd: () => number;
  /** powód, dla którego teraz nie wolno ruszać środków kont; null = można */
  blocked?: () => string | null;
  confirmMs?: number;
  pollMs?: number;
}

const usd = (raw: bigint) => Number(raw) / 10 ** USDC_DECIMALS;
const sol = (lamports: bigint) => Number(lamports) / 1e9;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const pos = (v: bigint) => (v > 0n ? v : 0n);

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
    logger.info({ address }, 'FOMO: utworzono portfel główny Solana (master)');
    return { address };
  }

  /** Klucz prywatny portfela głównego (import do Phantoma, wypłata) — odnotowane w logu, bez wartości. */
  reveal(): string {
    const blob = this.d.getSecret(MASTER_SECRET);
    if (!blob) throw new UserError('Portfel główny nie istnieje', 404);
    logger.warn('podgląd klucza portfela głównego Solana FOMO');
    return this.d.vault.decrypt(blob, MASTER_SECRET);
  }

  private async usdcRaw(owner: string): Promise<bigint> {
    return (await this.d.rpc.getTokenBalance(owner, USDC_MINT)).raw;
  }

  async status(): Promise<FomoMasterStatus> {
    const m = this.master();
    const read = <T,>(p: Promise<T>) => p.catch(() => null);
    const [mLam, mUsdc] = m ? await Promise.all([read(this.d.rpc.getBalanceLamports(m.address)), read(this.usdcRaw(m.address))]) : [null, null];
    const wallets: FomoMasterWalletRow[] = [];
    let spendableLam = mLam === null ? 0n : pos(BigInt(mLam) - MASTER_KEEP_LAMPORTS);
    for (const w of this.d.fomoWallets()) {
      const [lam, raw] = await Promise.all([read(this.d.rpc.getBalanceLamports(w.address)), read(this.usdcRaw(w.address))]);
      if (lam !== null) spendableLam += pos(BigInt(lam) - WALLET_KEEP_LAMPORTS);
      wallets.push({ id: w.id, label: w.label, address: w.address, native: lam === null ? null : lam / 1e9, usdc: raw === null ? null : usd(raw) });
    }
    const price = this.d.solUsd();
    const totalUsdc = (mUsdc === null ? 0 : usd(mUsdc)) + wallets.reduce((a, w) => a + (w.usdc ?? 0), 0);
    const totalNative = (mLam === null ? 0 : mLam / 1e9) + wallets.reduce((a, w) => a + (w.native ?? 0), 0);
    const totalUsd = totalUsdc + (price > 0 ? sol(spendableLam) * price : 0);
    const n = wallets.length;
    const required = this.d.requiredPerWalletUsd();
    const shortfallUsd = Math.max(0, required * n - totalUsd);
    return {
      chain: 'sol',
      nativeSymbol: 'SOL',
      master: m ? { address: m.address, native: mLam === null ? null : mLam / 1e9, usdc: mUsdc === null ? null : usd(mUsdc) } : null,
      wallets,
      nativeUsd: price,
      keepNative: sol(WALLET_KEEP_LAMPORTS),
      totalUsdc,
      totalNative,
      totalUsd,
      perWalletUsd: n ? totalUsd / n : 0,
      requiredPerWalletUsd: required,
      short: n > 0 && shortfallUsd > 0.005,
      shortfallUsd,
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
    if (why) throw new UserError(`Teraz nie ruszam środków kont FOMO: ${why}. Spróbuj za chwilę.`, 409);
    this.busy = what;
    try {
      return await fn(m);
    } finally {
      this.busy = null;
    }
  }

  private async needSol(m: SolanaKeypair, lamports: bigint): Promise<bigint> {
    const have = BigInt(await this.d.rpc.getBalanceLamports(m.address));
    if (have < lamports) {
      throw new UserError(
        `Na portfelu głównym jest ${sol(have).toFixed(5)} SOL, a na opłaty potrzeba ok. ${sol(lamports).toFixed(5)} SOL. Doładuj portfel główny SOL-em (${m.address}).`,
      );
    }
    return have;
  }

  /**
   * USDC i SOL z portfeli FOMO → portfel główny, jedną transakcją na konto. Na koncie zostaje `WALLET_KEEP_LAMPORTS`
   * SOL (własne opłaty konta, zamiana SOL → USDC pod zakup). Płatnik opłat: portfel główny.
   */
  collect(): Promise<FomoMasterOpResult> {
    return this.run('zbieranie USDC i SOL', async (m) => {
      const out: FomoMasterOpResult = { done: [], skipped: [], failed: [], message: '' };
      const masterAta = usdcAta(m.address);
      const masterHasAta = (await this.d.rpc.getTokenAccounts(m.address, USDC_MINT)).some((a) => a.address === masterAta);
      const wallets = this.d.fomoWallets();
      await this.needSol(m, BigInt(wallets.length * FEE_LAMPORTS + (masterHasAta ? 0 : ATA_RENT_LAMPORTS)));
      for (const w of wallets) {
        try {
          const accounts = (await this.d.rpc.getTokenAccounts(w.address, USDC_MINT)).filter((a) => a.amountRaw > 0n && a.programId === TOKEN_PROGRAM_ID);
          const usdcTotal = accounts.reduce((a, x) => a + x.amountRaw, 0n);
          const lamports = pos(BigInt(await this.d.rpc.getBalanceLamports(w.address)) - WALLET_KEEP_LAMPORTS);
          const solOut = lamports >= MIN_SOL_TRANSFER ? lamports : 0n;
          if (usdcTotal <= 0n && solOut <= 0n) {
            out.skipped.push({ label: w.label, reason: 'brak USDC i SOL ponad zapas' });
            continue;
          }
          const kp = this.d.keypairFor(w.id);
          const ixs: Ix[] = [];
          if (usdcTotal > 0n) ixs.push(createAtaIx(m.address, m.address), ...accounts.map((a) => transferIx(a.address, masterAta, kp.address, a.amountRaw)));
          if (solOut > 0n) ixs.push(solTransferIx(kp.address, m.address, solOut));
          const signature = await this.send([m, kp], ixs);
          out.done.push({ label: w.label, usdc: usd(usdcTotal), native: sol(solOut), ref: signature });
          logger.info({ wallet: w.label, usdc: usd(usdcTotal), sol: sol(solOut), signature }, 'FOMO master Solana: zebrano');
        } catch (err) {
          out.failed.push({ label: w.label, error: errText(err) });
          logger.warn({ wallet: w.label, err: errText(err) }, 'FOMO master Solana: zbieranie nieudane');
        }
      }
      const u = out.done.reduce((a, x) => a + x.usdc, 0);
      const s = out.done.reduce((a, x) => a + x.native, 0);
      out.message = `Zebrano $${u.toFixed(2)} USDC i ${s.toFixed(4)} SOL z ${out.done.length} kont na portfel główny.${out.failed.length ? ` Nieudane: ${out.failed.length}.` : ''}`;
      return out;
    });
  }

  /** USDC i SOL z portfela głównego po równo na każdy portfel FOMO (konto USDC zakładane, gdy go nie ma). */
  distribute(): Promise<FomoMasterOpResult> {
    return this.run('rozdzielanie USDC i SOL', async (m) => {
      const out: FomoMasterOpResult = { done: [], skipped: [], failed: [], message: '' };
      const wallets = this.d.fomoWallets();
      if (!wallets.length) throw new UserError('Brak portfeli Solany kont FOMO.');
      const n = BigInt(wallets.length);
      const masterAta = usdcAta(m.address);
      const usdcEach = (await this.usdcRaw(m.address)) / n;
      let missing = 0n;
      for (const w of wallets) {
        const has = (await this.d.rpc.getTokenAccounts(w.address, USDC_MINT)).some((a) => a.address === usdcAta(w.address));
        if (!has) missing++;
      }
      // opłaty i rent nowych kont USDC — z SOL portfela głównego, zanim policzymy, ile SOL rozdzielić
      const costs = n * BigInt(FEE_LAMPORTS) + (usdcEach >= MIN_TRANSFER_RAW ? missing * BigInt(ATA_RENT_LAMPORTS) : 0n);
      const have = await this.needSol(m, costs);
      const solEachRaw = pos(have - costs - MASTER_KEEP_LAMPORTS) / n;
      const solEach = solEachRaw >= MIN_SOL_TRANSFER ? solEachRaw : 0n;
      const usdcOk = usdcEach >= MIN_TRANSFER_RAW;
      if (!usdcOk && solEach <= 0n) {
        throw new UserError(`Na portfelu głównym jest za mało USDC i SOL, żeby rozdzielić na ${wallets.length} kont (SOL: ${sol(have).toFixed(4)}).`);
      }
      for (const w of wallets) {
        try {
          const ixs: Ix[] = [];
          if (usdcOk) ixs.push(createAtaIx(m.address, w.address), transferIx(masterAta, usdcAta(w.address), m.address, usdcEach));
          if (solEach > 0n) ixs.push(solTransferIx(m.address, w.address, solEach));
          const signature = await this.send([m], ixs);
          out.done.push({ label: w.label, usdc: usdcOk ? usd(usdcEach) : 0, native: sol(solEach), ref: signature });
          logger.info({ wallet: w.label, usdc: usdcOk ? usd(usdcEach) : 0, sol: sol(solEach), signature }, 'FOMO master Solana: wysłano');
        } catch (err) {
          out.failed.push({ label: w.label, error: errText(err) });
          logger.warn({ wallet: w.label, err: errText(err) }, 'FOMO master Solana: wysyłka nieudana');
        }
      }
      out.message = `Rozdzielono po $${usdOk(usdcOk, usdcEach)} USDC i ${sol(solEach).toFixed(4)} SOL na ${out.done.length} kont.${out.failed.length ? ` Nieudane: ${out.failed.length}.` : ''}`;
      return out;
    });
  }
}

const usdOk = (ok: boolean, raw: bigint) => (ok ? usd(raw) : 0).toFixed(2);

export function registerFomoMasterRoutes(app: FastifyInstance, master: FomoMasterWallet): void {
  app.get('/api/fomo-master/sol', async () => master.status());
  app.post('/api/fomo-master/sol/generate', async () => master.generate());
  app.post('/api/fomo-master/sol/reveal', async () => ({ secret: master.reveal() }));
  app.post('/api/fomo-master/sol/collect', async () => master.collect());
  app.post('/api/fomo-master/sol/distribute', async () => master.distribute());
}
