import { useEffect, useRef, useState } from 'react';
import { DEFAULT_TACTICS } from '../../../shared/tactics.ts';
import type { AccountInfo, SessionWalletTier } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { fmtCompact, fmtUsd } from '../format.ts';
import { toast, useStore } from '../store.ts';
import { Panel } from './ui.tsx';

const SAVE_DELAY_MS = 250;

interface TradeSizeCfg {
  minTradeUsd: number;
  maxTradeUsd: number;
  tradeSizing: 'random' | 'fixed';
  fixedTradeUsd: number;
}

/**
 * Maks. wolumen/h, jaki bot może teraz realnie wygenerować: kwotę transakcji ogranicza to, ile mają portfele, a
 * tempo — odstęp między zakupami plus czas trzymania pozycji (tyle kapitał czeka, zanim sprzedaż zwolni go na
 * kolejny zakup, przy obecnej mocy bota). Kupno i sprzedaż liczą się osobno do wolumenu, więc jeden cykl to 2×
 * kwota transakcji. Szacunek z uśrednionych ustawień — realne tempo zależy też od losowego udziału portfeli
 * w fali i sygnałów rynku, które mogą je spowolnić, więc to raczej górny sufit niż pewna liczba.
 */
function estimateMaxVolumePerHourUsd(opts: {
  walletsCount: number;
  walletsBalanceUsd: number;
  cfg: TradeSizeCfg;
  buyCooldownSeconds: number;
  buyCooldownMaxSeconds: number;
  minHoldSeconds: number;
  maxHoldSeconds: number;
  powerPct: number;
}): number {
  const { walletsCount, walletsBalanceUsd, cfg, buyCooldownSeconds, buyCooldownMaxSeconds, minHoldSeconds, maxHoldSeconds, powerPct } = opts;
  if (walletsCount <= 0 || walletsBalanceUsd <= 0) return 0;
  const configuredTradeUsd = cfg.tradeSizing === 'fixed' ? cfg.fixedTradeUsd : (cfg.minTradeUsd + cfg.maxTradeUsd) / 2;
  const perWalletUsd = walletsBalanceUsd / walletsCount;
  const tradeUsd = Math.min(configuredTradeUsd, perWalletUsd);
  if (tradeUsd < cfg.minTradeUsd) return 0; // portfel za chudy nawet na minimalną transakcję
  const cooldownSeconds = (buyCooldownSeconds + buyCooldownMaxSeconds) / 2 / Math.max(0.01, powerPct / 100);
  const holdSeconds = maxHoldSeconds > 0 ? (minHoldSeconds + maxHoldSeconds) / 2 : minHoldSeconds;
  const cycleSeconds = Math.max(1, cooldownSeconds + holdSeconds);
  const tradesPerHour = 3600 / cycleSeconds;
  return walletsCount * tradeUsd * 2 * tradesPerHour;
}

/** Zakładka „Sesja”: włącznik celu wolumenu 24h i suwak mocy bota — oba zapisują się od razu. */
export function BotPowerPanel({ chain, walletTier }: { chain?: string; walletTier?: SessionWalletTier } = {}) {
  const trading = useStore((s) => s.settings.trading);
  const premium = useStore((s) => s.settings.premium);
  const tactics = useStore((s) => s.settings.tactics) ?? DEFAULT_TACTICS;
  const session = useStore((s) => s.session);
  const walletState = useStore((s) => s.wallet);
  const saved = trading.botPower ?? 100;
  const targetUsd = trading.volumeTargetUsd ?? tactics.counterflow.volumeTargetUsd ?? 0;
  const [power, setPower] = useState(saved);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [account, setAccount] = useState<AccountInfo | null>(null);

  useEffect(() => {
    api.get<AccountInfo>('/api/account').then(setAccount).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!timer.current) setPower(saved);
  }, [saved]);

  const fail = (err: unknown) => toast((err as Error).message, 'error');

  const changePower = (value: number) => {
    setPower(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      api.put('/api/settings/trading', { botPower: value }).catch(fail);
    }, SAVE_DELAY_MS);
  };

  const toggleTarget = async (enabled: boolean) => {
    try {
      // taktyka i bieżące ustawienia razem — inaczej Playzone pokazałby taktykę jako nieaktywną
      await api.put('/api/settings/tactics', { counterflow: { ...tactics.counterflow, volumeTargetEnabled: enabled } });
      await api.put('/api/settings/trading', { volumeTargetEnabled: enabled, volumeTargetUsd: targetUsd });
    } catch (err) {
      fail(err);
    }
  };

  // sesja aktywna → jej sieć/portfele; przed startem → sieć wybranego tokena i tier z ekranu startu (propsy)
  const effectiveChain = session?.chain ?? chain ?? 'solana';
  const effectiveTier: SessionWalletTier = session?.walletTier ?? walletTier ?? 'standard';
  const kind = effectiveChain === 'solana' ? 'solana' : 'evm';
  const priceUsd = kind === 'solana' ? walletState.solUsd : (walletState.evm?.nativeUsd ?? 0);
  const mainBalance = (kind === 'solana' ? walletState.solBalance : walletState.evm?.nativeBalance) ?? 0;
  const hasMain = kind === 'solana' ? !!account?.walletAddress : !!account?.evmWalletAddress;
  const balanceOf = (id: number) => walletState.extra.find((x) => x.id === id)?.nativeBalance ?? 0;
  const activeCfg = trading.entryMode === 'counterflow' ? tactics.counterflow : trading;

  const tierVolume = (tier: 'standard' | 'premium', cfg: TradeSizeCfg): number => {
    const wallets = (account?.tradingWallets ?? []).filter((w) => w.enabled && w.kind === kind && (w.tier ?? 'standard') === tier);
    let count = wallets.length;
    let balanceUsd = wallets.reduce((sum, w) => sum + balanceOf(w.id), 0) * priceUsd;
    if (tier === 'standard' && hasMain) {
      count += 1;
      balanceUsd += mainBalance * priceUsd;
    }
    // portfele premium nie wrzucają w rynek więcej niż ich wspólny limit kapitału w pozycjach naraz
    if (tier === 'premium') balanceUsd = Math.min(balanceUsd, premium.maxDeployedUsd);
    return estimateMaxVolumePerHourUsd({
      walletsCount: count,
      walletsBalanceUsd: balanceUsd,
      cfg,
      buyCooldownSeconds: activeCfg.buyCooldownSeconds,
      buyCooldownMaxSeconds: activeCfg.buyCooldownMaxSeconds,
      minHoldSeconds: activeCfg.minHoldSeconds,
      maxHoldSeconds: activeCfg.maxHoldSeconds,
      powerPct: power,
    });
  };

  const maxVolumePerHour = account
    ? (effectiveTier !== 'premium' ? tierVolume('standard', trading) : 0) + (effectiveTier !== 'standard' ? tierVolume('premium', premium) : 0)
    : null;

  return (
    <Panel title="Tempo bota">
      <div className="bp">
        <label className="toggle">
          <input type="checkbox" checked={!!trading.volumeTargetEnabled} onChange={(e) => void toggleTarget(e.target.checked)} />
          <span className="track" />
          <span>
            Cel wolumenu 24h <span className="muted">(${fmtCompact(targetUsd)})</span>
          </span>
        </label>
        <label className="bp-power">
          <span>Moc</span>
          <input type="range" min={25} max={300} step={5} value={power} onChange={(e) => changePower(Number(e.target.value))} style={{ '--p': `${((power - 25) / 275) * 100}%` } as React.CSSProperties} />
          <b className="mono">{power}%</b>
        </label>
        {maxVolumePerHour !== null && (
          <div
            className="bp-cap small muted"
            title="Szacunek: kwota transakcji ograniczona środkami w portfelach sesji, tempo — odstępem między zakupami i czasem trzymania przy obecnej mocy. Kupno i sprzedaż liczą się osobno do wolumenu. Realne tempo bywa niższe (zależy też od sygnałów rynku i losowego udziału portfeli w fali)."
          >
            Maks. wolumen przy obecnym stanie portfeli: <b>{fmtUsd(maxVolumePerHour)}</b>/h (~{fmtCompact(maxVolumePerHour * 24)}/24h)
          </div>
        )}
      </div>
    </Panel>
  );
}
