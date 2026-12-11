// Portfele główne (master) kont FOMO — wspólny kształt dla Solany (USDC + SOL) i BNB Chain (USDC + BNB).
// Serwer: server/src/services/fomoMaster.ts (Solana), server/src/services/fomoMasterBnb.ts (BNB); panel:
// web/src/components/FomoMasterSettings.tsx.

export type FomoMasterChain = 'sol' | 'bnb';

export interface FomoMasterWalletRow {
  id: number;
  label: string;
  address: string;
  /** saldo waluty sieci (SOL / BNB); null = nie udało się odczytać */
  native: number | null;
  /** saldo USDC; null = nie udało się odczytać */
  usdc: number | null;
}

export interface FomoMasterStatus {
  chain: FomoMasterChain;
  nativeSymbol: 'SOL' | 'BNB';
  master: { address: string; native: number | null; usdc: number | null } | null;
  wallets: FomoMasterWalletRow[];
  /** kurs waluty sieci w USD (0 = nieznany) */
  nativeUsd: number;
  /** ile waluty sieci zostaje na każdym koncie przy zbieraniu (opłaty, gaz) */
  keepNative: number;
  totalUsdc: number;
  totalNative: number;
  /** wartość do podziału w USD: całe USDC + waluta sieci ponad zapasy */
  totalUsd: number;
  perWalletUsd: number;
  /** ile musi mieć konto na jeden callout (USD) */
  requiredPerWalletUsd: number;
  /** suma za niska, żeby każde konto miało środki na callout */
  short: boolean;
  shortfallUsd: number;
  busy: string | null;
}

export interface FomoMasterOpResult {
  done: { label: string; usdc: number; native: number; ref: string }[];
  skipped: { label: string; reason: string }[];
  failed: { label: string; error: string }[];
  message: string;
}
