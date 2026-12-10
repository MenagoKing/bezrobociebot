Fragment 15/15: Plik server/src/services/cache.ts (cały) — Redis; ten plik nie jest nigdzie importowany
(server/src/services/cache.ts, linie 1–71)

```ts
// services/cache.ts
import { Redis } from 'ioredis';

const redis = new Redis({
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: Number(process.env.REDIS_PORT) || 6379,
  password: process.env.REDIS_PASSWORD,
  keyPrefix: 'bot:',
  retryStrategy: (times: number) => Math.min(times * 50, 2000),
});

const POOL_CACHE_TTL = 5; // sekund – stan puli jest stabilny
const PRICE_CACHE_TTL = 2; // sekund – cena zmienia się szybciej

export interface PoolState {
  // dostosuj do swojej rzeczywistej struktury
  reserves: { token0: number; token1: number };
  price: number;
  lpSupply: number;
}

// TODO: podłącz prawdziwe źródło (RPC łańcucha) — na razie tylko szkielet, żeby plik się kompilował
async function fetchPoolStateFromChain(_poolAddress: string): Promise<PoolState | null> {
  throw new Error('fetchPoolStateFromChain nie jest jeszcze zaimplementowane');
}

// TODO: podłącz prawdziwe źródło ceny (np. Jupiter) — na razie tylko szkielet, żeby plik się kompilował
async function fetchPriceFromOracle(_token: string): Promise<number | null> {
  throw new Error('fetchPriceFromOracle nie jest jeszcze zaimplementowane');
}

// Pobierz stan puli (z cache lub łańcucha)
export async function getPoolState(poolAddress: string): Promise<PoolState | null> {
  const key = `pool:${poolAddress}`;
  const cached = await redis.get(key);
  if (cached) return JSON.parse(cached);

  const state = await fetchPoolStateFromChain(poolAddress); // Twoja funkcja RPC
  if (state) {
    await redis.setex(key, POOL_CACHE_TTL, JSON.stringify(state));
  }
  return state;
}

// Pobierz cenę tokena w USD
export async function getPrice(token: string): Promise<number | null> {
  const key = `price:${token}`;
  const cached = await redis.get(key);
  if (cached) return parseFloat(cached);

  const price = await fetchPriceFromOracle(token); // np. Chainlink, Jupiter
  if (price !== null) {
    await redis.setex(key, PRICE_CACHE_TTL, price.toString());
  }
  return price;
}

// Po naszych transakcjach – usuń cache dla danej puli
export async function invalidatePool(poolAddress: string) {
  await redis.del(`pool:${poolAddress}`);
}

// Sprawdzenie dostępności Redis
export async function healthCheck(): Promise<boolean> {
  try {
    await redis.ping();
    return true;
  } catch {
    return false;
  }
}
```
