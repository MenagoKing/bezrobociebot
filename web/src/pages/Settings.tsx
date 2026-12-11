import { useEffect, useState, type ReactNode } from 'react';
import { useStore } from '../store.ts';
import { InfoTip } from '../components/ui.tsx';
import { MarketDynamics } from './MarketDynamics.tsx';
import { Statistics } from './Statistics.tsx';
import { AdvancedStats } from './AdvancedStats.tsx';
import { SystemConnections, SystemMonitoring } from './System.tsx';
import type { WalletTier } from '../../../shared/types.ts';
import { CalloutHoldSettings } from '../components/CalloutHoldSettings.tsx';
import { FomoMasterBnbSettings, FomoMasterSettings } from '../components/FomoMasterSettings.tsx';
import { PremiumRiskSettings, PremiumStrategySettings, RiskSettings, StrategySettings } from './TradingConfig.tsx';

/** Ikony liniowe (24×24, kolor z currentColor) — spójne z resztą panelu, bez emotek. */
function SvgIcon({ children }: { children: ReactNode }) {
  return (
    <svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const ICONS = {
  strategy: (
    <SvgIcon>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" />
    </SvgIcon>
  ),
  risk: (
    <SvgIcon>
      <path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.3-7.5 9.5-4.3-1.2-7.5-4.9-7.5-9.5V6L12 3z" />
      <path d="M9 12l2 2 4-4" />
    </SvgIcon>
  ),
  market: (
    <SvgIcon>
      <path d="M3 17l5.5-5.5 4 4L21 7" />
      <path d="M15 7h6v6" />
    </SvgIcon>
  ),
  stats: (
    <SvgIcon>
      <path d="M4 20h16" />
      <rect x="5.5" y="11" width="3" height="7" rx="0.6" />
      <rect x="10.5" y="6" width="3" height="12" rx="0.6" />
      <rect x="15.5" y="9" width="3" height="9" rx="0.6" />
    </SvgIcon>
  ),
  advanced: (
    <SvgIcon>
      <path d="M4 20V4" />
      <path d="M4 20h16" />
      <path d="M7 15l3.5-4 3 2.5L19 7" />
      <circle cx="19" cy="7" r="1.2" fill="currentColor" />
    </SvgIcon>
  ),
  monitoring: (
    <SvgIcon>
      <path d="M3 12h4l2.5-6 5 12 2.5-6H21" />
    </SvgIcon>
  ),
  connections: (
    <SvgIcon>
      <circle cx="12" cy="5" r="2.2" />
      <circle cx="5" cy="19" r="2.2" />
      <circle cx="19" cy="19" r="2.2" />
      <path d="M12 7.2v4.3M12 11.5l-5.6 5.6M12 11.5l5.6 5.6" />
    </SvgIcon>
  ),
};

export type SettingsSectionId = 'strategy' | 'risk' | 'callouts' | 'market' | 'stats' | 'advanced' | 'monitoring' | 'connections';

interface Section {
  id: SettingsSectionId;
  group: string;
  icon: ReactNode;
  title: string;
  /** krótko: co tu znajdziesz */
  desc: string;
  render: () => ReactNode;
  /** wersja dla portfeli premium; brak = sekcja wspólna dla zwykłych i premium */
  renderPremium?: () => ReactNode;
}

const SECTIONS: Section[] = [
  {
    id: 'strategy',
    group: 'Bot',
    icon: ICONS.strategy,
    title: 'Handel',
    desc: 'Kwoty, pozycje, wejście i wyjście',
    render: () => <StrategySettings />,
    renderPremium: () => <PremiumStrategySettings />,
  },
  {
    id: 'risk',
    group: 'Bot',
    icon: ICONS.risk,
    title: 'Ryzyko',
    desc: 'Limity strat i bezpieczeństwo',
    render: () => <RiskSettings />,
    renderPremium: () => <PremiumRiskSettings />,
  },
  {
    id: 'callouts',
    group: 'Bot',
    icon: (
      <SvgIcon>
        <path d="M3 11l18-5v12L3 14v-3z" />
        <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
      </SvgIcon>
    ),
    title: 'Callouty',
    desc: 'Pozycje FOMO, portfele główne (Solana, BNB)',
    render: () => (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <CalloutHoldSettings />
        <FomoMasterSettings />
        <FomoMasterBnbSettings />
      </div>
    ),
  },
  {
    id: 'market',
    group: 'Bot',
    icon: ICONS.market,
    title: 'Analiza rynku',
    desc: 'Jak bot ocenia rynek',
    render: () => <MarketDynamics />,
  },
  {
    id: 'stats',
    group: 'Wyniki',
    icon: ICONS.stats,
    title: 'Statystyki',
    desc: 'Wynik i rozliczenie sesji',
    render: () => <Statistics />,
  },
  {
    id: 'advanced',
    group: 'Wyniki',
    icon: ICONS.advanced,
    title: 'Zaawansowane',
    desc: 'Wolumen, koszty, callouty, sieci',
    render: () => <AdvancedStats />,
  },
  {
    id: 'monitoring',
    group: 'System',
    icon: ICONS.monitoring,
    title: 'Monitoring',
    desc: 'Błędy, stan serwera, kopie',
    render: () => <SystemMonitoring />,
  },
  {
    id: 'connections',
    group: 'System',
    icon: ICONS.connections,
    title: 'Sieci i połączenia',
    desc: 'Sieci, RPC i odświeżanie',
    render: () => <SystemConnections />,
  },
];

const GROUPS = [...new Set(SECTIONS.map((s) => s.group))];
const IDS = new Set(SECTIONS.map((s) => s.id));

/** Sekcja z adresu: #settings/<sekcja>. */
function readSection(): SettingsSectionId {
  const sub = window.location.hash.slice(1).split('/')[1] as SettingsSectionId | undefined;
  return sub && IDS.has(sub) ? sub : 'strategy';
}

const TIER_KEY = 'soldesk.settingsTier';

export function Settings() {
  const [active, setActive] = useState<SettingsSectionId>(readSection);
  /** czyje ustawienia edytujemy: portfele zwykłe (małe kwoty) albo premium (własne kwoty i limity) */
  const [tier, setTierState] = useState<WalletTier>(() => (localStorage.getItem(TIER_KEY) === 'premium' ? 'premium' : 'standard'));
  const setTier = (t: WalletTier) => {
    setTierState(t);
    localStorage.setItem(TIER_KEY, t);
  };
  const errors = useStore((s) => s.health?.unacknowledgedErrors ?? 0);

  useEffect(() => {
    const on = () => setActive(readSection());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  const open = (id: SettingsSectionId) => {
    window.location.hash = `settings/${id}`;
    window.scrollTo(0, 0);
  };

  const section = SECTIONS.find((s) => s.id === active)!;

  return (
    <>
      <div>
        <h1 className="page-title">
          Ustawienia
          <InfoTip>Wybierz, co chcesz zmienić. Zmiany działają od razu — bez restartu.</InfoTip>
        </h1>
      </div>

      {/* zwykłe / premium — portfele premium mają własne kwoty i limity (Handel, Ryzyko), reszta jest wspólna */}
      <div className="row" style={{ gap: 10 }}>
        <div className="seg" role="tablist" aria-label="Rodzaj portfeli">
          {(['standard', 'premium'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tier === t} className={tier === t ? 'on' : ''} onClick={() => setTier(t)}>
              {t === 'premium' ? 'Portfele premium' : 'Portfele zwykłe'}
            </button>
          ))}
        </div>
        <InfoTip>{tier === 'premium' ? 'Kwoty i limity dla portfeli premium (Handel, Ryzyko). Pozostałe sekcje są wspólne.' : 'Ustawienia portfeli zwykłych i wspólne dla wszystkich.'}</InfoTip>
      </div>

      {/* wybór sekcji — zwarte kafle pogrupowane tematycznie */}
      <nav className="settings-groups" aria-label="Sekcje ustawień">
        {GROUPS.map((g) => {
          const items = SECTIONS.filter((s) => s.group === g);
          return (
            <div className="settings-group" key={g} style={{ gridColumn: `span ${items.length}` }}>
              <span className="settings-group-label">{g}</span>
              <div className="settings-tiles" style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}>
                {items.map((s) => (
                  <button key={s.id} className={`settings-tile ${s.id === active ? 'on' : ''}`} onClick={() => open(s.id)} aria-current={s.id === active ? 'page' : undefined}>
                    <span className="settings-tile-ico">{s.icon}</span>
                    <span className="settings-tile-text">
                      <span className="settings-tile-title">
                        {s.title}
                        {s.id === 'monitoring' && errors > 0 && <span className="nav-badge">{errors}</span>}
                      </span>
                      <span className="settings-tile-desc">{s.desc}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </nav>

      <section className="settings-content">
        <div className="settings-body" key={`${section.id}-${tier}`}>
          {tier === 'premium' && !section.renderPremium && <div className="small muted" style={{ marginBottom: 10 }}>Ta sekcja jest wspólna dla portfeli zwykłych i premium.</div>}
          {tier === 'premium' && section.renderPremium ? section.renderPremium() : section.render()}
        </div>
      </section>
    </>
  );
}
