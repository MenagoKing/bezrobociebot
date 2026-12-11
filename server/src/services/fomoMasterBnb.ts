import type { FastifyInstance } from 'fastify';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import type { FomoMasterOpResult, FomoMasterStatus, FomoMasterWalletRow } from '../../../shared/fomoMaster.ts';
import { logger } from '../core/logger.ts';
import { UserError } from '../core/util.ts';
import type { Vault } from '../security/vault.ts';

// Portfel główny (master) na BNB Chain dla kont FOMO — odpowiednik services/fomoMaster.ts (Solana: USDC + SOL).
// Portfele BNB kont FOMO trzymają BNB (z niego bot dosyła cash FOMO mostem BNB → USDC i płaci gaz przy sprzedaży spod
// calloutów) oraz USDC na BNB Chain (BEP-20, 18 miejsc). Jeden mechanizm dla obu walut:
//  - „Zbierz” — USDC i BNB ze wszystkich portfeli BNB kont FOMO na portfel główny (na koncie zostaje zapas na gaz);
//  - „Rozdziel” — USDC i BNB z portfela głównego po równo na każdy portfel BNB kont FOMO.

export const MASTER_BNB_SECRET = 'fomo_master_bnb_key';
/** zwykły przelew BNB */
const TRANSFER_GAS = 21_000n;
/** przelew tokena (ERC-20 transfer) — z zapasem */
const TOKEN_TRANSFER_GAS = 70_000n;
/** tyle BNB zostaje na portfelu głównym po rozdzieleniu (zaokrąglenia, gaz kolejnej operacji) */
const MASTER_KEEP_WEI = 500_000_000_000_000n; // 0,0005 BNB
/** mniejszych kwot USDC nie przelewamy (0,01 USDC przy 18 miejscach) */
const MIN_USDC_WEI = 10_000_000_000_000_000n;
/** mniejszych kwot BNB nie przelewamy */
const MIN_BNB_WEI = 100_000_000_000_000n; // 0,0001 BNB

export interface FomoMasterBnbDeps {
  vault: Vault;
  getSecret: (name: string) => string | null;
  setSecret: (name: string, ciphertext: string) => void;
  liveEnabled: boolean;
  /** portfele BNB kont FOMO (włączone, z kluczem) */
  fomoWallets: () => { id: number; address: string; label: string }[];
  accountFor: (walletId: number) => PrivateKeyAccount;
  balanceWei: (address: string) => Promise<bigint>;
  /** saldo USDC na BNB Chain (18 miejsc) */
  usdcWei: (address: string) => Promise<bigint>;
  gasPriceWei: () => Promise<bigint>;
  /** przelew BNB; zwraca hash po potwierdzeniu */
  sendNative: (from: PrivateKeyAccount, to: string, wei: bigint) => Promise<string>;
  /** przelew USDC (BEP-20); zwraca hash po potwierdzeniu */
  sendUsdc: (from: PrivateKeyAccount, to: string, wei: bigint) => Promise<string>;
  /** kurs BNB w USD (0 = nieznany) */
  bnbUsd: () => Promise<number>;
  /** zapas na gaz zostawiany na portfelu konta przy zbieraniu (wei) */
  keepOnWalletWei: () => bigint;
  /** ile konto potrzebuje na jeden callout w USD (przy pustym cash: dosłanie USDC mostem) */
  requiredPerWalletUsd: () => number;
  /** powód, dla którego teraz nie wolno ruszać środków kont; null = można */
  blocked?: () => string | null;
}

const bnb = (wei: bigint) => Number(wei) / 1e18;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const pos = (v: bigint) => (v > 0n ? v : 0n);

export class FomoMasterBnb {
  private readonly d: FomoMasterBnbDeps;
  private busy: string | null = null;
  private cache: PrivateKeyAccount | null = null;

  constructor(deps: FomoMasterBnbDeps) {
    this.d = deps;
  }

  private master(): PrivateKeyAccount | null {
    if (this.cache) return this.cache;
    const blob = this.d.getSecret(MASTER_BNB_SECRET);
    if (!blob) return null;
    this.cache = privateKeyToAccount(this.d.vault.decrypt(blob, MASTER_BNB_SECRET) as `0x${string}`);
    return this.cache;
  }

  generate(): { address: string } {
    if (this.d.getSecret(MASTER_BNB_SECRET)) throw new UserError('Portfel główny BNB już istnieje — nie tworzę nowego (na obecnym mogą być środki).', 409);
    this.d.setSecret(MASTER_BNB_SECRET, this.d.vault.encrypt(generatePrivateKey(), MASTER_BNB_SECRET));
    this.cache = null;
    const address = this.master()!.address;
    logger.info({ address }, 'FOMO: utworzono portfel główny BNB (master)');
    return { address };
  }

  reveal(): string {
    const blob = this.d.getSecret(MASTER_BNB_SECRET);
    if (!blob) throw new UserError('Portfel główny BNB nie istnieje', 404);
    logger.warn('podgląd klucza portfela głównego BNB FOMO');
    return this.d.vault.decrypt(blob, MASTER_BNB_SECRET);
  }

  async status(): Promise<FomoMasterStatus> {
    const m = this.master();
    const read = <T,>(p: Promise<T>) => p.catch(() => null);
    const [mWei, mUsdc, price] = await Promise.all([
      m ? read(this.d.balanceWei(m.address)) : Promise.resolve(null),
      m ? read(this.d.usdcWei(m.address)) : Promise.resolve(null),
      this.d.bnbUsd().catch(() => 0),
    ]);
    const keep = this.d.keepOnWalletWei();
    let spendable = mWei === null ? 0n : pos(mWei - MASTER_KEEP_WEI);
    const wallets: FomoMasterWalletRow[] = [];
    for (const w of this.d.fomoWallets()) {
      const [wei, u] = await Promise.all([read(this.d.balanceWei(w.address)), read(this.d.usdcWei(w.address))]);
      if (wei !== null) spendable += pos(wei - keep);
      wallets.push({ id: w.id, label: w.label, address: w.address, native: wei === null ? null : bnb(wei), usdc: u === null ? null : bnb(u) });
    }
    const totalUsdc = (mUsdc === null ? 0 : bnb(mUsdc)) + wallets.reduce((a, w) => a + (w.usdc ?? 0), 0);
    const totalNative = (mWei === null ? 0 : bnb(mWei)) + wallets.reduce((a, w) => a + (w.native ?? 0), 0);
    const totalUsd = totalUsdc + (price > 0 ? bnb(spendable) * price : 0);
    const n = wallets.length;
    const required = this.d.requiredPerWalletUsd();
    const shortfallUsd = Math.max(0, required * n - totalUsd);
    return {
      chain: 'bnb',
      nativeSymbol: 'BNB',
      master: m ? { address: m.address, native: mWei === null ? null : bnb(mWei), usdc: mUsdc === null ? null : bnb(mUsdc) } : null,
      wallets,
      nativeUsd: price,
      keepNative: bnb(keep),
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

  private async run(what: string, fn: (m: PrivateKeyAccount, gasPrice: bigint) => Promise<FomoMasterOpResult>): Promise<FomoMasterOpResult> {
    if (!this.d.liveEnabled) throw new UserError('Handel prawdziwymi środkami jest wyłączony na serwerze (LIVE_TRADING_ENABLED) — przelewy niemożliwe.');
    const m = this.master();
    if (!m) throw new UserError('Najpierw wygeneruj portfel główny BNB.');
    if (this.busy) throw new UserError(`Trwa już: ${this.busy} — poczekaj na koniec.`, 409);
    const why = this.d.blocked?.();
    if (why) throw new UserError(`Teraz nie ruszam środków kont FOMO na BNB: ${why}. Spróbuj za chwilę.`, 409);
    this.busy = what;
    try {
      // cena gazu z zapasem 30% (może urosnąć między odczytem a wysyłką)
      return await fn(m, ((await this.d.gasPriceWei()) * 13n) / 10n);
    } finally {
      this.busy = null;
    }
  }

  /**
   * USDC i BNB z portfeli kont FOMO → portfel główny. Najpierw USDC (gaz z BNB konta), potem BNB ponad zapas na gaz.
   * Opłaty płaci portfel konta.
   */
  collect(): Promise<FomoMasterOpResult> {
    return this.run('zbieranie USDC i BNB', async (m, gasPrice) => {
      const out: FomoMasterOpResult = { done: [], skipped: [], failed: [], message: '' };
      const keep = this.d.keepOnWalletWei();
      for (const w of this.d.fomoWallets()) {
        const acc = this.d.accountFor(w.id);
        let usdcSent = 0n;
        let bnbSent = 0n;
        const refs: string[] = [];
        try {
          const usdc = await this.d.usdcWei(w.address);
          if (usdc >= MIN_USDC_WEI) {
            const balance = await this.d.balanceWei(w.address);
            if (balance < TOKEN_TRANSFER_GAS * gasPrice) throw new Error(`za mało BNB na gaz do przelewu USDC (${bnb(balance).toFixed(5)} BNB)`);
            refs.push(await this.d.sendUsdc(acc, m.address, usdc));
            usdcSent = usdc;
          }
          const amount = (await this.d.balanceWei(w.address)) - keep - TRANSFER_GAS * gasPrice;
          if (amount >= MIN_BNB_WEI) {
            refs.push(await this.d.sendNative(acc, m.address, amount));
            bnbSent = amount;
          }
          if (!refs.length) {
            out.skipped.push({ label: w.label, reason: 'brak USDC i BNB ponad zapas na gaz' });
            continue;
          }
          out.done.push({ label: w.label, usdc: bnb(usdcSent), native: bnb(bnbSent), ref: refs.join(', ') });
          logger.info({ wallet: w.label, usdc: bnb(usdcSent), bnb: bnb(bnbSent), refs }, 'FOMO master BNB: zebrano');
        } catch (err) {
          // część mogła już przejść (np. USDC tak, BNB nie) — zapisujemy, co poszło
          if (refs.length) out.done.push({ label: w.label, usdc: bnb(usdcSent), native: bnb(bnbSent), ref: refs.join(', ') });
          out.failed.push({ label: w.label, error: errText(err) });
          logger.warn({ wallet: w.label, err: errText(err) }, 'FOMO master BNB: zbieranie nieudane');
        }
      }
      const u = out.done.reduce((a, x) => a + x.usdc, 0);
      const b = out.done.reduce((a, x) => a + x.native, 0);
      out.message = `Zebrano $${u.toFixed(2)} USDC i ${b.toFixed(5)} BNB z ${out.done.length} kont na portfel główny.${out.failed.length ? ` Nieudane: ${out.failed.length}.` : ''}`;
      return out;
    });
  }

  /** USDC i BNB z portfela głównego po równo na każdy portfel BNB kont FOMO. Opłaty płaci portfel główny. */
  distribute(): Promise<FomoMasterOpResult> {
    return this.run('rozdzielanie USDC i BNB', async (m, gasPrice) => {
      const out: FomoMasterOpResult = { done: [], skipped: [], failed: [], message: '' };
      const wallets = this.d.fomoWallets();
      if (!wallets.length) throw new UserError('Brak portfeli BNB kont FOMO.');
      const n = BigInt(wallets.length);
      const usdcEachRaw = (await this.d.usdcWei(m.address)) / n;
      const usdcEach = usdcEachRaw >= MIN_USDC_WEI ? usdcEachRaw : 0n;
      const balance = await this.d.balanceWei(m.address);
      // gaz wszystkich przelewów (USDC i BNB) — z BNB portfela głównego, zanim policzymy, ile BNB rozdzielić
      const gas = n * gasPrice * ((usdcEach > 0n ? TOKEN_TRANSFER_GAS : 0n) + TRANSFER_GAS);
      if (balance < gas) {
        throw new UserError(`Na portfelu głównym jest ${bnb(balance).toFixed(5)} BNB, a na gaz potrzeba ok. ${bnb(gas).toFixed(5)} BNB. Doładuj portfel główny BNB-em (${m.address}).`);
      }
      const bnbEachRaw = pos(balance - gas - MASTER_KEEP_WEI) / n;
      const bnbEach = bnbEachRaw >= MIN_BNB_WEI ? bnbEachRaw : 0n;
      if (usdcEach <= 0n && bnbEach <= 0n) throw new UserError(`Na portfelu głównym jest za mało USDC i BNB, żeby rozdzielić na ${wallets.length} kont.`);
      for (const w of wallets) {
        const refs: string[] = [];
        let usdcSent = 0n;
        let bnbSent = 0n;
        try {
          if (usdcEach > 0n) {
            refs.push(await this.d.sendUsdc(m, w.address, usdcEach));
            usdcSent = usdcEach;
          }
          if (bnbEach > 0n) {
            refs.push(await this.d.sendNative(m, w.address, bnbEach));
            bnbSent = bnbEach;
          }
          out.done.push({ label: w.label, usdc: bnb(usdcSent), native: bnb(bnbSent), ref: refs.join(', ') });
          logger.info({ wallet: w.label, usdc: bnb(usdcSent), bnb: bnb(bnbSent), refs }, 'FOMO master BNB: wysłano');
        } catch (err) {
          if (refs.length) out.done.push({ label: w.label, usdc: bnb(usdcSent), native: bnb(bnbSent), ref: refs.join(', ') });
          out.failed.push({ label: w.label, error: errText(err) });
          logger.warn({ wallet: w.label, err: errText(err) }, 'FOMO master BNB: wysyłka nieudana');
        }
      }
      out.message = `Rozdzielono po $${bnb(usdcEach).toFixed(2)} USDC i ${bnb(bnbEach).toFixed(5)} BNB na ${wallets.length - out.failed.length} kont.${out.failed.length ? ` Nieudane: ${out.failed.length}.` : ''}`;
      return out;
    });
  }
}

export function registerFomoMasterBnbRoutes(app: FastifyInstance, master: FomoMasterBnb): void {
  app.get('/api/fomo-master/bnb', async () => master.status());
  app.post('/api/fomo-master/bnb/generate', async () => master.generate());
  app.post('/api/fomo-master/bnb/reveal', async () => ({ secret: master.reveal() }));
  app.post('/api/fomo-master/bnb/collect', async () => master.collect());
  app.post('/api/fomo-master/bnb/distribute', async () => master.distribute());
}
