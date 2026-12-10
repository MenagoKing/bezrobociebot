import { RetryableError, errorMessage } from '../core/util.ts';

export interface ParsedTokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number; uiAmountString?: string; uiAmount: number | null };
}

export interface ParsedTransaction {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: ParsedTokenBalance[];
    postTokenBalances?: ParsedTokenBalance[];
  } | null;
  transaction: { message: { accountKeys: ({ pubkey: string } | string)[] } };
}

/** Minimalny klient JSON-RPC Solany (fetch, timeouty, rozróżnienie błędów ponawialnych). */
export class SolanaRpc {
  private getUrl: () => string;
  private id = 0;

  constructor(getUrl: () => string) {
    this.getUrl = getUrl;
  }

  async call<T>(method: string, params: unknown[], timeoutMs = 15_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.getUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new RetryableError(`RPC ${method}: ${errorMessage(err)}`);
    }
    if (res.status === 429 || res.status >= 500) throw new RetryableError(`RPC ${method}: HTTP ${res.status}`);
    if (!res.ok) throw new Error(`RPC ${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (body.error) throw new Error(`RPC ${method}: ${body.error.message}`);
    return body.result as T;
  }

  async getBalanceLamports(address: string): Promise<number> {
    const r = await this.call<{ value: number }>('getBalance', [address, { commitment: 'confirmed' }]);
    return r.value;
  }

  /**
   * Salda SOL wielu adresów w jednym zapytaniu (getMultipleAccounts, limit 100 adresów/zapytanie —
   * dłuższe listy lecą kolejnymi zapytaniami pod rząd, nie równolegle). Zamiast N równoległych getBalance,
   * które przy dziesiątkach portfeli naraz zalewają RPC i kończą się HTTP 429.
   */
  async getMultipleBalancesLamports(addresses: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      const r = await this.call<{ value: ({ lamports: number } | null)[] }>('getMultipleAccounts', [chunk, { commitment: 'confirmed' }]);
      chunk.forEach((addr, idx) => out.set(addr, r.value[idx]?.lamports ?? 0));
    }
    return out;
  }

  /** Surowe konta (właściciel-program, lamporty, dane) — po 100 adresów na zapytanie; null = konta nie ma. */
  async getMultipleAccountsRaw(addresses: string[]): Promise<({ owner: string; lamports: number; data: Buffer } | null)[]> {
    const out: ({ owner: string; lamports: number; data: Buffer } | null)[] = [];
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      const r = await this.call<{ value: ({ owner: string; lamports: number; data: [string, string] } | null)[] }>('getMultipleAccounts', [
        chunk,
        { commitment: 'confirmed', encoding: 'base64' },
      ]);
      for (let j = 0; j < chunk.length; j++) {
        const a = r.value[j];
        out.push(a ? { owner: a.owner, lamports: a.lamports, data: Buffer.from(a.data[0], 'base64') } : null);
      }
    }
    return out;
  }

  /** Suma sald tokena (wszystkie konta danego właściciela dla danego minta). */
  async getTokenBalance(owner: string, mint: string): Promise<{ raw: bigint; ui: number; decimals: number }> {
    const r = await this.call<{
      value: { account: { data: { parsed: { info: { tokenAmount: { amount: string; decimals: number; uiAmountString: string } } } } } }[];
    }>('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    let raw = 0n;
    let decimals = 0;
    for (const acc of r.value) {
      const amt = acc.account.data.parsed.info.tokenAmount;
      raw += BigInt(amt.amount);
      decimals = amt.decimals;
    }
    return { raw, ui: Number(raw) / 10 ** decimals, decimals };
  }

  /** Konta tokena danego minta należące do właściciela — z programem (SPL Token / Token-2022), rentem i saldem. */
  async getTokenAccounts(owner: string, mint: string): Promise<{ address: string; programId: string; lamports: number; amountRaw: bigint }[]> {
    const r = await this.call<{
      value: { pubkey: string; account: { lamports: number; owner: string; data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[];
    }>('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    return r.value.map((v) => ({
      address: v.pubkey,
      programId: v.account.owner,
      lamports: v.account.lamports,
      amountRaw: BigInt(v.account.data.parsed.info.tokenAmount.amount),
    }));
  }

  async getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const r = await this.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    return r.value;
  }

  async sendTransaction(base64Tx: string): Promise<string> {
    return this.call<string>('sendTransaction', [
      base64Tx,
      { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 },
    ]);
  }

  async getSignatureStatus(signature: string): Promise<{ confirmationStatus: string | null; err: unknown } | null> {
    const [status] = await this.getSignatureStatuses([signature]);
    return status ?? null;
  }

  /**
   * Status wielu podpisów w jednym zapytaniu (limit węzła ok. 256/zapytanie — przy wielu portfelach handlujących
   * naraz to jedno zapytanie zamiast N, patrz SignatureConfirmer, który z tego korzysta do potwierdzania transakcji).
   */
  async getSignatureStatuses(signatures: string[]): Promise<({ confirmationStatus: string | null; err: unknown } | null)[]> {
    if (signatures.length === 0) return [];
    const out: ({ confirmationStatus: string | null; err: unknown } | null)[] = [];
    for (let i = 0; i < signatures.length; i += 256) {
      const chunk = signatures.slice(i, i + 256);
      const r = await this.call<{ value: ({ confirmationStatus: string | null; err: unknown } | null)[] }>(
        'getSignatureStatuses',
        [chunk, { searchTransactionHistory: true }],
      );
      out.push(...r.value);
    }
    return out;
  }

  async getBlockHeight(): Promise<number> {
    return this.call<number>('getBlockHeight', [{ commitment: 'confirmed' }]);
  }

  async getTransaction(signature: string): Promise<ParsedTransaction | null> {
    return this.call<ParsedTransaction | null>('getTransaction', [
      signature,
      { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
    ]);
  }
}
