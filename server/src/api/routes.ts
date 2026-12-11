import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CALLOUT_SECTION_MAX_COUNT, CALLOUT_TEMPLATE_MAX_COUNT, CALLOUT_TEMPLATE_MAX_LENGTH } from '../../../shared/calloutTemplates.ts';
import { CALLOUT_IMAGE_MAX_BYTES } from '../../../shared/calloutImages.ts';
import { FOMO_USER_RE } from '../../../shared/fomoProfile.ts';
import { SESSION_WALLET_TIERS, WALLET_TIERS, type AppStateSnapshot, type CalloutSections, type SettingsSection, type Trade } from '../../../shared/types.ts';
import type { AppContext } from '../app.ts';
import { DEFAULT_SETTINGS, formatZodError } from '../config/schema.ts';
import { LIVE_CONFIRM_PHRASE } from '../engine/trading.ts';
import { openExternal } from '../core/openExternal.ts';
import { CHART_TFS } from '../market/chartCandles.ts';
import { UserError } from '../core/util.ts';
import { looksLikePrivateRpc } from '../evm/evmClients.ts';
import { WALLET_SECRETS } from '../services/accountService.ts';
import { registerCalloutRoutes } from '../services/pumpCalloutBrowser.ts';
import { registerGmgnCalloutRoutes } from '../services/gmgmCalloutBot.ts';
import { registerFomoCalloutRoutes } from '../services/fomoCalloutBot.ts';
import { registerFomoUsdcRoutes } from '../services/fomoUsdc.ts';
import { registerFomoMasterRoutes } from '../services/fomoMaster.ts';
import { registerFomoMasterBnbRoutes } from '../services/fomoMasterBnb.ts';
import { registerBnbUsdcRoutes } from '../services/bnbUsdc.ts';
import { manualCalloutRule, registerCalloutAutoRoutes } from '../services/calloutAuto.ts';
import { isEvmAddress } from '../market/provider.ts';
import type { CalloutHoldDeps } from '../services/calloutPositionGuard.ts';

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new UserError(formatZodError(r.error));
  return r.data;
}

const idParam = z.object({ id: z.coerce.number().int().positive() });
const SECTIONS = Object.keys(DEFAULT_SETTINGS) as SettingsSection[];

function csvEscape(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function tradesCsv(trades: Trade[]): string {
  const cols: (keyof Trade)[] = ['id', 'ts', 'side', 'tokenSymbol', 'amount', 'priceSol', 'priceUsd', 'valueSol', 'valueUsd', 'feeSol', 'networkFeeSol', 'solUsd', 'mode', 'reason', 'txSignature'];
  const rows = [...trades].reverse().map((t) => cols.map((c) => (c === 'ts' ? new Date(t.ts).toISOString() : csvEscape(t[c]))).join(','));
  return [cols.join(','), ...rows].join('\n');
}

/** Identyfikator zbudowanego panelu — pozwala otwartej karcie wykryć, że serwer ma nowszą wersję. */
function panelBuildId(webDist: string): string {
  const index = path.join(webDist, 'index.html');
  return fs.existsSync(index) ? createHash('sha1').update(fs.readFileSync(index)).digest('hex').slice(0, 12) : 'dev';
}

export function registerRoutes(app: FastifyInstance, ctx: AppContext): void {
  const buildId = panelBuildId(ctx.env.webDist);
  const { coordinator, repo, settings, market, stats, account, wallet, health, backup, engine, queue } = ctx;

  app.get('/api/health', async () => ({ ok: true, uptimeSec: Math.round(process.uptime()) }));

  // ---------- stan ----------
  const snapshotState = (): AppStateSnapshot & { meta: Record<string, unknown> } => {
    const session = coordinator.activeSession();
    const solUsd = market.solUsdNow();
    return {
      bot: engine.snapshot(),
      session,
      token: session ? repo.getSessionToken(session.id) : null,
      market: { snapshot: market.snapshot, analysis: market.analysis, candles: market.candles(), feed: market.feed, flow: market.trades.slice(-60) },
      positions: session ? stats.withMarks(repo.listOpenPositions(session.id), market.snapshot?.priceSol, solUsd) : [],
      trades: repo.listTrades({ limit: 100 }),
      orders: session ? repo.listOrders({ sessionId: session.id, limit: 50 }) : [],
      stats: coordinator.currentStats(),
      wallet: wallet.state,
      health: health.current,
      settings: settings.get(),
      meta: { liveTradingEnabled: ctx.env.liveTradingEnabled, liveConfirmPhrase: LIVE_CONFIRM_PHRASE, version: '0.1.0', buildId },
    };
  };
  app.get('/api/state', async () => snapshotState());

  // ---------- token / sesja ----------
  app.get('/api/token/resolve', async (req) => {
    const q = parse(z.object({ address: z.string().min(1), source: z.enum(['live']).default('live') }), req.query);
    return market.resolve(q.address, q.source);
  });
  app.get('/api/token/search', async (req) => {
    const q = parse(z.object({ q: z.string().trim().min(2).max(80) }), req.query);
    return market.search(q.q);
  });
  app.get('/api/token/preview', async (req) => {
    const q = parse(z.object({ address: z.string().min(1), source: z.enum(['live']).default('live') }), req.query);
    return market.preview(q.address, q.source);
  });

  // ---------- holders: wygenerowane konta kupują token sesji ----------
  app.get('/api/holders/status', async () => ({ run: ctx.holders.status() }));
  app.post('/api/holders/start', async (req) => {
    const b = parse(z.object({ count: z.number().int().min(1).max(200), sumUsd: z.number().positive().max(1_000_000) }), req.body);
    return { run: await ctx.holders.start(b) };
  });
  app.post('/api/holders/stop', async () => ({ run: ctx.holders.stop() }));
  app.post('/api/holders/close', async () => ({ run: ctx.holders.closeNow() }));

  // linki do pump.fun / GMGN / eksploratorów otwierane w przeglądarce systemu, nie w panelu
  app.post('/api/open-external', async (req) => {
    const b = parse(z.object({ url: z.string().url().max(2000) }), req.body);
    const u = new URL(b.url);
    if (u.protocol !== 'https:') throw new UserError('Można otwierać tylko linki https');
    await openExternal(u.toString());
    return { ok: true };
  });

  app.get('/api/token/candles', async (req) => {
    const q = parse(
      z.object({ address: z.string().min(1), tf: z.coerce.number().int().refine((v) => (CHART_TFS as readonly number[]).includes(v), 'nieobsługiwany interwał') }),
      req.query,
    );
    return market.chartCandles(q.address, q.tf);
  });

  app.post('/api/session/start', async (req) => {
    const b = parse(
      z.object({
        tokenAddress: z.string().min(1),
        mode: z.enum(['paper', 'live']),
        // aplikacja produkcyjna: tylko prawdziwe dane rynkowe (symulator rynku służy wyłącznie testom automatycznym)
        dataSource: z.enum(['live']).default('live'),
        startingCapitalUsd: z.number().positive().optional(),
        confirmPhrase: z.string().optional(),
        walletTier: z.enum(SESSION_WALLET_TIERS).default('standard'),
        walletPlatform: z.enum(['all', 'pumpfun', 'gmgn', 'fomo']).default('all'),
      }),
      req.body,
    );
    return coordinator.startSession(b);
  });
  app.post('/api/session/pause', async () => coordinator.pause('ręcznie z panelu'));
  app.post('/api/session/resume', async () => coordinator.resume());
  app.post('/api/session/stop', async (req) => {
    const b = parse(z.object({ liquidate: z.boolean().default(true) }), req.body);
    return coordinator.stop(b);
  });
  app.post('/api/session/emergency-stop', async () => coordinator.emergencyStop());

  app.post('/api/commands/buy', async (req) => coordinator.manualBuy(parse(z.object({ usd: z.number().positive() }), req.body).usd));
  app.post('/api/commands/sell', async (req) =>
    coordinator.manualSell(parse(z.object({ positionId: z.number().int().positive() }), req.body).positionId),
  );
  app.post('/api/commands/sell-all', async () => coordinator.sellAll());

  // ---------- ustawienia i presety ----------
  app.get('/api/settings', async () => settings.get());
  app.put('/api/settings/:section', async (req) => {
    const { section } = req.params as { section: SettingsSection };
    if (!SECTIONS.includes(section)) throw new UserError('Nieznana sekcja', 404);
    if (section === 'evm') {
      // adres z kluczem API nie może trafić do ustawień jawnym tekstem — ma osobne, szyfrowane pole
      const chains = (req.body as { chains?: { key?: unknown; rpcUrl?: unknown }[] } | null)?.chains ?? [];
      const leaked = chains.find((c) => typeof c?.rpcUrl === 'string' && looksLikePrivateRpc(c.rpcUrl));
      if (leaked) {
        throw new UserError(`Adres RPC sieci ${String(leaked.key)} zawiera klucz API — wklej go w pole „Prywatny RPC (zaszyfrowany)” w edycji sieci, a w polu RPC zostaw publiczny adres.`);
      }
    }
    const updated = settings.update(section, req.body);
    if (section === 'analysis') market.reanalyze();
    return updated;
  });
  // prywatne RPC sieci EVM: zapis szyfrowany w sejfie, panel dostaje tylko hosta
  app.get('/api/evm/private-rpc', async () => account.evmRpcList());
  app.put('/api/evm/private-rpc/:chain', async (req) => {
    const { chain } = parse(z.object({ chain: z.string().regex(/^[a-z0-9-]{2,40}$/) }), req.params);
    const { url } = parse(z.object({ url: z.string().min(1).max(2048) }), req.body);
    const list = account.setEvmRpcUrl(chain, url);
    void wallet.refresh();
    return list;
  });
  app.post('/api/evm/private-rpc/:chain/delete', async (req) => {
    const { chain } = parse(z.object({ chain: z.string().regex(/^[a-z0-9-]{2,40}$/) }), req.params);
    const list = account.deleteEvmRpcUrl(chain);
    void wallet.refresh();
    return list;
  });
  app.post('/api/settings/:section/reset', async (req) => {
    const { section } = req.params as { section: SettingsSection };
    if (!SECTIONS.includes(section)) throw new UserError('Nieznana sekcja', 404);
    return settings.update(section, structuredClone(DEFAULT_SETTINGS[section]));
  });

  app.get('/api/presets', async (req) => {
    const q = parse(z.object({ kind: z.enum(['trading', 'analysis']).optional() }), req.query);
    return repo.listPresets(q.kind);
  });
  app.post('/api/presets', async (req) => {
    const b = parse(z.object({ kind: z.enum(['trading', 'analysis']), name: z.string().trim().min(1).max(60) }), req.body);
    const s = settings.get();
    const data = b.kind === 'trading' ? { trading: s.trading, risk: s.risk } : { analysis: s.analysis };
    const id = repo.upsertPreset(b.kind, b.name, data);
    return repo.getPreset(id);
  });
  app.post('/api/presets/:id/apply', async (req) => {
    const { id } = parse(idParam, req.params);
    const preset = repo.getPreset(id);
    if (!preset) throw new UserError('Preset nie istnieje', 404);
    const data = preset.data as Partial<Record<SettingsSection, unknown>>;
    for (const section of ['trading', 'risk', 'analysis'] as const) {
      if (data[section]) settings.update(section, data[section]);
    }
    if (data.analysis) market.reanalyze();
    return settings.get();
  });
  app.delete('/api/presets/:id', async (req) => {
    repo.deletePreset(parse(idParam, req.params).id);
    return { ok: true };
  });

  // ---------- sekcje calloutów: każda ma własne szablony i zdjęcia; bot i losowanie w panelu biorą z aktywnej ----------
  const images = ctx.calloutImages;
  const sectionName = z.object({ name: z.string().trim().min(1, 'Podaj nazwę sekcji').max(40, 'Nazwa sekcji może mieć najwyżej 40 znaków') });
  const sectionsState = (): CalloutSections => ({
    sections: repo.listCalloutSections().map((x) => ({ ...x, images: images.list(x.id).length })),
    active: repo.activeCalloutSection(),
  });
  const sectionExists = (id: number) => repo.listCalloutSections().some((x) => x.id === id);
  app.get('/api/callout-sections', async () => sectionsState());
  // nowa sekcja jest pusta (bez szablonów i zdjęć) i od razu staje się aktywna
  app.post('/api/callout-sections', async (req) => {
    const all = repo.listCalloutSections();
    if (all.length >= CALLOUT_SECTION_MAX_COUNT) throw new UserError(`Limit to ${CALLOUT_SECTION_MAX_COUNT} sekcji`);
    const raw = (req.body ?? {}) as { name?: unknown };
    const name = typeof raw.name === 'string' && raw.name.trim() ? parse(sectionName, raw).name : `Sekcja ${all.length + 1}`;
    repo.setActiveCalloutSection(repo.createCalloutSection(name));
    return sectionsState();
  });
  app.put('/api/callout-sections/active', async (req) => {
    const { id } = parse(z.object({ id: z.coerce.number().int().positive() }), req.body);
    if (!sectionExists(id)) throw new UserError('Nie ma takiej sekcji', 404);
    repo.setActiveCalloutSection(id);
    return sectionsState();
  });
  app.put('/api/callout-sections/:id', async (req) => {
    if (!repo.renameCalloutSection(parse(idParam, req.params).id, parse(sectionName, req.body).name)) throw new UserError('Nie ma takiej sekcji', 404);
    return sectionsState();
  });
  // usuwa sekcję z jej szablonami i zdjęciami; ostatniej sekcji nie da się usunąć
  app.delete('/api/callout-sections/:id', async (req) => {
    const { id } = parse(idParam, req.params);
    if (!sectionExists(id)) throw new UserError('Nie ma takiej sekcji', 404);
    if (repo.listCalloutSections().length <= 1) throw new UserError('To jedyna sekcja — nie można jej usunąć');
    repo.deleteCalloutSection(id);
    images.removeSection(id);
    return sectionsState();
  });

  // ---------- własne szablony calloutów (aktywnej sekcji; tylko zapis tekstu) ----------
  // szablon to sama treść; nazwa jest opcjonalna (panel jej nie pokazuje)
  const templateBody = z.string().trim().min(1, 'Szablon jest pusty').max(CALLOUT_TEMPLATE_MAX_LENGTH, `Szablon może mieć najwyżej ${CALLOUT_TEMPLATE_MAX_LENGTH} znaków`);
  const calloutTemplate = z.object({ name: z.string().trim().max(60).default(''), body: templateBody });
  const tooMany = `Za dużo szablonów (maks. ${CALLOUT_TEMPLATE_MAX_COUNT}) — usuń nieużywane`;
  app.get('/api/callout-templates', async () => repo.listCalloutTemplates());
  app.post('/api/callout-templates', async (req) => {
    if (repo.listCalloutTemplates().length >= CALLOUT_TEMPLATE_MAX_COUNT) throw new UserError(tooMany);
    return repo.createCalloutTemplate(parse(calloutTemplate, req.body));
  });
  // dodawanie masowe: powtórki (w paczce i względem zapisanych) są pomijane; paczka ponad limit nie zapisuje się wcale
  app.post('/api/callout-templates/bulk', async (req) => {
    const { bodies } = parse(z.object({ bodies: z.array(templateBody).min(1, 'Brak szablonów do dodania').max(CALLOUT_TEMPLATE_MAX_COUNT, tooMany) }), req.body);
    const saved = repo.listCalloutTemplates();
    const known = new Set(saved.map((t) => t.body));
    const fresh = [...new Set(bodies)].filter((b) => !known.has(b));
    const free = CALLOUT_TEMPLATE_MAX_COUNT - saved.length;
    if (fresh.length > free) throw new UserError(`Limit to ${CALLOUT_TEMPLATE_MAX_COUNT} szablonów — zmieści się jeszcze ${Math.max(free, 0)}, a nowych jest ${fresh.length}. Nic nie dodano.`);
    repo.createCalloutTemplates(fresh);
    return { added: fresh.length, skipped: bodies.length - fresh.length };
  });
  app.put('/api/callout-templates/:id', async (req) => {
    const updated = repo.updateCalloutTemplate(parse(idParam, req.params).id, parse(calloutTemplate, req.body));
    if (!updated) throw new UserError('Nie ma takiego szablonu', 404);
    return updated;
  });
  app.delete('/api/callout-templates/:id', async (req) => {
    repo.deleteCalloutTemplate(parse(idParam, req.params).id);
    return { ok: true };
  });

  // ---------- zdjęcia do calloutów pump.fun aktywnej sekcji (bot dołącza losowe z szansą CALLOUT_IMAGE_CHANCE) ----------
  const imageName = z.object({ name: z.string().min(1).max(200) });
  app.get('/api/callout-images', async () => images.list(repo.activeCalloutSection()));
  // plik w JSON jako base64 (panel wysyła po jednym zdjęciu) — stąd większy limit niż globalne 2 MB
  app.post('/api/callout-images', { bodyLimit: Math.ceil(CALLOUT_IMAGE_MAX_BYTES * 1.4) + 4096 }, async (req) => {
    const body = parse(z.object({ filename: z.string().max(255).default('zdjecie'), data: z.string().min(1, 'Plik jest pusty') }), req.body);
    return images.add(body.filename, Buffer.from(body.data.replace(/^data:[^,]*,/, ''), 'base64'), repo.activeCalloutSection());
  });
  app.get('/api/callout-images/:name/file', async (req, reply) => {
    const { name } = parse(imageName, req.params);
    // ?s=<sekcja> — adres pliku nie zmienia znaczenia po przełączeniu sekcji (przeglądarka trzyma go w cache)
    const { s: section } = parse(z.object({ s: z.coerce.number().int().positive().optional() }), req.query);
    const file = images.filePath(name, section ?? repo.activeCalloutSection());
    if (!file) throw new UserError('Nie ma takiego zdjęcia', 404);
    return reply.type(images.mime(name)).header('cache-control', 'private, max-age=86400').send(fs.createReadStream(file));
  });
  app.delete('/api/callout-images/:name', async (req) => {
    images.remove(parse(imageName, req.params).name, repo.activeCalloutSection());
    return { ok: true };
  });

  // blokada sprzedaży na czas publikacji calloutu (żeby silnik nie zamknął pozycji, o której bot właśnie pisze) —
  // wspólne dla pump.fun/GMGN/FOMO, patrz services/calloutPositionGuard.ts
  const calloutHold: CalloutHoldDeps = { repo, coordinator, queue, platformSell: ctx.calloutSeller };

  // sprzedaż CAŁEGO salda tokena z portfela handlowego poza sesją (resztki po calloutach, np. Xanai na kontach FOMO,
  // których FOMO nie liczy jako pozycji) — ta sama droga co sprzedaż tokenów spod calloutu; nie w trakcie sesji live
  // gaz na portfel EVM: przelew małej kwoty waluty natywnej TYLKO między portfelami handlowymi (najwyżej 0,01) —
  // np. żeby portfel z 0 BNB mógł sprzedać resztki tokena; nie w trakcie sesji live
  app.post('/api/account/send-gas', async (req) => {
    const b = parse(z.object({ fromWalletId: z.number().int().positive(), toWalletId: z.number().int().positive(), chain: z.string().min(2).max(32), amount: z.number().positive().max(0.01) }), req.body);
    if (coordinator.activeSession()?.mode === 'live') throw new UserError('Najpierw zakończ sesję live — bot używa teraz portfeli.', 409);
    const from = repo.getTradingWallet(b.fromWalletId);
    const to = repo.getTradingWallet(b.toWalletId);
    if (!from || !to || from.kind !== 'evm' || to.kind !== 'evm') throw new UserError('Oba portfele muszą być portfelami handlowymi EVM.');
    const tx = await ctx.evmLive.sendNative(from.id, b.chain, to.address, BigInt(Math.round(b.amount * 1e18)));
    return { tx };
  });

  app.post('/api/account/sell-token/:walletId', async (req) => {
    const walletId = Number((req.params as { walletId: string }).walletId);
    const b = parse(z.object({ token: z.string().min(32).max(64), chain: z.string().min(2).max(32) }), req.body);
    if (coordinator.activeSession()?.mode === 'live') throw new UserError('Najpierw zakończ sesję live — bot używa teraz portfeli.', 409);
    const raw = await ctx.calloutSeller.balanceRaw(walletId, b.token, b.chain);
    if (raw === null) throw new UserError('Nie da się odczytać salda (handel live wyłączony, zły portfel albo sieć).');
    if (raw === 0n) return { walletId, sold: '0', tx: null };
    const tx = await ctx.calloutSeller.sell(walletId, b.token, b.chain, raw);
    return { walletId, sold: raw.toString(), tx };
  });

  // portfele z TERAZ otwartą pozycją w tokenie bieżącej sesji — panel Callout losuje „losowe konto” tylko z nich,
  // bo bez pozycji nie da się ani kupić (pump.fun/FOMO), ani sensownie napisać callouta o tokenie
  app.get('/api/callout/open-wallets', async () => {
    const session = coordinator.activeSession();
    if (!session) return { addresses: [], sessionAddresses: null };
    const openWalletIds = new Set(repo.listOpenPositions(session.id).map((p) => p.walletId));
    // portfele sesji (jej poziom: zwykłe, premium albo oba) — panel losuje konta do calloutów tylko z nich
    const sessionIds = coordinator.sessionWalletIds();
    const wallets = repo.listTradingWallets();
    const addresses = wallets.filter((w) => openWalletIds.has(w.id)).map((w) => w.address.toLowerCase());
    const sessionAddresses = wallets.filter((w) => sessionIds.has(w.id)).map((w) => w.address.toLowerCase());
    return { addresses, sessionAddresses };
  });

  // callout na pump.fun (okno Chrome): endpointy są razem z całą obsługą w services/pumpCalloutBrowser.ts
  // ręczne callouty: te same reguły platform co auto-callouty (które portfele publikują, kwota pozycji pod callout)
  const calloutRule = (platform: 'pumpfun' | 'gmgn' | 'fomo') => (address: string) => {
    const w = repo.findTradingWalletByAddress(isEvmAddress(address) ? 'evm' : 'solana', address);
    return manualCalloutRule(ctx.calloutAuto.getConfig(), platform, w?.tier ?? 'standard');
  };
  registerCalloutRoutes(app, ctx.pumpCallout, calloutHold, calloutRule('pumpfun'));

  // callout na GMGN (osobne okno Chrome, logowanie ręczne jak na pump.fun): services/gmgmCalloutBot.ts
  registerGmgnCalloutRoutes(app, ctx.gmgnCallout, calloutHold, calloutRule('gmgn'));

  // callout na fomo.family (to samo: konto na portfel, ręczne logowanie Apple/Google w oknie, potem tło)
  registerFomoCalloutRoutes(app, ctx.fomoCallout, calloutHold, calloutRule('fomo'), (walletId, buyUsd) => ctx.fomoUsdc.fundBuy(walletId, buyUsd));
  registerFomoUsdcRoutes(app, ctx.fomoUsdc);
  registerFomoMasterRoutes(app, ctx.fomoMaster);
  registerFomoMasterBnbRoutes(app, ctx.fomoMasterBnb);
  registerBnbUsdcRoutes(app, ctx.bnbUsdc);
  // zakładka Overview — pełne salda portfeli (odczyt w tle; POST uruchamia go od razu)
  app.get('/api/overview', async () => ctx.overview.status());
  app.post('/api/overview/refresh', async () => {
    ctx.overview.refresh();
    return ctx.overview.status();
  });
  // cash FOMO (USDC na adresie Solany konta) wg adresu portfela BNB — odczyt z łańcucha co ok. 2 min
  app.get('/api/callout/fomo-cash', async () => ctx.fomoCash());
  registerCalloutAutoRoutes(app, ctx.calloutAuto);
  // pozycje FOMO trzymane dłużej (tryb „managed”): podgląd i ręczne zamknięcie
  app.get('/api/callout/fomo/positions', async () => ({ ...ctx.fomoBook.status(), managed: ctx.calloutAuto.managedFomo() }));
  app.post('/api/callout/fomo/positions/:walletId/close', async (req) => {
    const id = Number((req.params as { walletId: string }).walletId);
    if (!Number.isInteger(id)) throw new UserError('Złe id portfela');
    const closed = await ctx.fomoBook.closeNow(id, 'zamknięcie ręczne (panel)');
    return { ...ctx.fomoBook.status(), justClosed: closed };
  });
  app.post('/api/callout/fomo/positions/close-all', async () => {
    ctx.fomoBook.closeAll('zamknięcie wszystkich (panel)');
    return ctx.fomoBook.status();
  });

  // ---------- rynek ----------
  app.get('/api/market', async () => ({ token: market.token, snapshot: market.snapshot, analysis: market.analysis, candles: market.candles(), feed: market.feed }));
  app.post('/api/market/reanalyze', async () => market.reanalyze());

  // ---------- dane handlowe ----------
  app.get('/api/positions', async (req) => {
    const q = parse(z.object({ sessionId: z.coerce.number().int().optional(), status: z.enum(['open', 'closed', 'all']).default('all') }), req.query);
    const sessionId = q.sessionId ?? coordinator.activeSession()?.id ?? repo.listSessions(1)[0]?.id;
    if (!sessionId) return [];
    const list = repo.listPositions(sessionId).filter((p) => q.status === 'all' || p.status === q.status);
    const live = coordinator.activeSession()?.id === sessionId;
    return live ? stats.withMarks(list, market.snapshot?.priceSol, market.solUsdNow()) : list;
  });
  app.get('/api/trades', async (req) => {
    const q = parse(z.object({ sessionId: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(10000).default(500) }), req.query);
    return repo.listTrades({ sessionId: q.sessionId, limit: q.limit });
  });
  app.get('/api/orders', async (req) => {
    const q = parse(z.object({ sessionId: z.coerce.number().int().optional() }), req.query);
    return repo.listOrders({ sessionId: q.sessionId ?? coordinator.activeSession()?.id, limit: 200 });
  });
  // transakcje o niepewnym wyniku (wysłane, bez potwierdzenia) — do podglądu i ręcznego ponownego sprawdzenia
  app.get('/api/orders/uncertain', async () => queue.uncertainOrders());
  app.post('/api/orders/:id/recheck', async (req) => queue.recheck(parse(idParam, req.params).id));

  // zakończona sesja: podsumowanie z chwili zakończenia (kapitał, saldo), a liczby z samych transakcji — przeliczone,
  // żeby starsze sesje też miały pola dodane później (kwota zakupów, koszt obrotu)
  const withTradeStats = (session: NonNullable<ReturnType<typeof repo.getSession>>) => {
    // kurs z chwili zakończenia (z podsumowania) — nie bieżący kurs innej sieci
    const fresh = stats.compute(session, session.summary ? { solUsd: session.summary.solUsd, balanceSol: session.summary.balance.sol } : {});
    return session.summary ? { ...session.summary, totalVolume: fresh.totalVolume, buyVolume: fresh.buyVolume, sellVolume: fresh.sellVolume, calloutVolume: fresh.calloutVolume, totalPnl: fresh.totalPnl, pnlPct: fresh.pnlPct, execution: fresh.execution, ledger: fresh.ledger } : fresh;
  };
  const ledgerOf = (s: NonNullable<ReturnType<typeof repo.getSession>>) => {
    const active = coordinator.activeSession()?.id === s.id;
    if (active) return coordinator.currentStats()?.ledger ?? stats.ledger.session(s, { nativeUsd: market.nativeUsdNow(s.chain) });
    return stats.ledger.session(s, { priceSol: 0, nativeUsd: s.summary?.solUsd ?? market.nativeUsdNow(s.chain) });
  };
  // lista sesji z rozliczeniem z księgi (wolumen, callouty, pozycje, koszty, wynik)
  app.get('/api/sessions', async () => repo.listSessions(200).map((s) => ({ ...s, ledger: ledgerOf(s) })));
  app.get('/api/stats/advanced', async (req) => {
    const { range } = parse(z.object({ range: z.enum(['1h', '3h', '12h', '24h', '7d', '30d', 'all']).default('24h') }), req.query);
    return stats.ledger.advanced(range, ledgerOf);
  });
  app.get('/api/sessions/:id', async (req) => {
    const { id } = parse(idParam, req.params);
    const session = repo.getSession(id);
    if (!session) throw new UserError('Sesja nie istnieje', 404);
    const active = coordinator.activeSession()?.id === id;
    return {
      session,
      token: repo.getSessionToken(id),
      config: repo.getSessionConfig(id),
      stats: active ? coordinator.currentStats() : withTradeStats(session),
      positions: repo.listPositions(id),
      trades: repo.listTrades({ sessionId: id, limit: 2000 }),
      equity: repo.listEquity(id),
    };
  });
  app.get('/api/sessions/:id/export', async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const { format } = parse(z.object({ format: z.enum(['csv', 'json']).default('json') }), req.query);
    const session = repo.getSession(id);
    if (!session) throw new UserError('Sesja nie istnieje', 404);
    const trades = repo.listTrades({ sessionId: id, limit: 1_000_000 });
    if (format === 'csv') {
      reply.header('content-disposition', `attachment; filename="soldesk-session-${id}-trades.csv"`);
      return reply.type('text/csv; charset=utf-8').send('﻿' + tradesCsv(trades));
    }
    const active = coordinator.activeSession()?.id === id;
    reply.header('content-disposition', `attachment; filename="soldesk-session-${id}.json"`);
    return {
      exportedAt: new Date().toISOString(),
      session,
      token: repo.getSessionToken(id),
      stats: active ? coordinator.currentStats() : withTradeStats(session),
      config: repo.getSessionConfig(id),
      positions: repo.listPositions(id),
      trades,
      equity: repo.listEquity(id, 5000),
    };
  });
  app.get('/api/stats/current', async () => coordinator.currentStats());
  // łączny wolumen w okresach: transakcje bota (live) + callouty poza księgą sesji
  app.get('/api/stats/volume', async () => {
    const now = Date.now();
    const H = 3_600_000;
    const windows: [string, string, number][] = [['1h', '1 h', H], ['3h', '3 h', 3 * H], ['12h', '12 h', 12 * H], ['24h', '24 h', 24 * H], ['7d', 'Tydzień', 168 * H], ['all', 'Całość', 0]];
    return windows.map(([key, label, ms]) => {
      const v = repo.volumeSince(ms ? now - ms : 0);
      return { key, label, totalUsd: v.tradesUsd + v.calloutsUsd, ...v };
    });
  });


  // ---------- konto i portfel ----------
  app.get('/api/account', async () => account.get());
  app.put('/api/account', async (req) => {
    const updated = account.update(req.body);
    void wallet.refresh();
    return updated;
  });
  app.put('/api/account/secrets/:name', async (req) => {
    const { name } = req.params as { name: string };
    const updated = account.setSecret(name, parse(z.object({ value: z.string().max(4096) }), req.body).value);
    void wallet.refresh();
    return updated;
  });
  const assertNoLiveSession = () => {
    if (coordinator.activeSession()?.mode === 'live') throw new UserError('Najpierw zakończ sesję live — portfel jest w użyciu', 409);
  };
  app.post('/api/account/secrets/:name/delete', async (req) => {
    const { name } = req.params as { name: string };
    const { expectAddress } = parse(z.object({ expectAddress: z.string().max(64).optional() }), req.body ?? {});
    if (WALLET_SECRETS.includes(name)) {
      assertNoLiveSession();
      // panel podaje adres bota, którego klucz chce usunąć — gdy aktywny bot się zmienił, nie kasujemy klucza nowego
      if (expectAddress !== undefined) {
        const info = account.get();
        const current = name === 'evm_private_key' ? info.evmWalletAddress : info.walletAddress;
        const same = name === 'evm_private_key' ? current?.toLowerCase() === expectAddress.toLowerCase() : current === expectAddress;
        if (!same) throw new UserError('Aktywny bot zmienił się w międzyczasie — odśwież listę i zaznacz boty ponownie. Nic nie usunięto.', 409);
      }
    }
    const updated = await account.deleteSecret(name);
    void wallet.refresh();
    return updated;
  });
  app.post('/api/account/generate-wallet', async (req) => {
    const { kind } = parse(z.object({ kind: z.enum(['solana', 'evm']) }), req.body);
    assertNoLiveSession();
    const result = account.generateWallet(kind);
    void wallet.refresh();
    return result;
  });
  app.post('/api/account/change-wallet', async (req) => {
    const input = parse(
      z.object({
        kind: z.enum(['solana', 'evm']),
        source: z.enum(['generate', 'import', 'archive']),
        privateKey: z.string().max(4096).optional(),
        archiveId: z.number().int().positive().optional(),
      }),
      req.body,
    );
    assertNoLiveSession();
    const result = await account.changeWallet(input);
    await wallet.refresh();
    return result;
  });
  // login i hasło do pump.fun przypisane do portfela bota
  const addressParam = z.object({ address: z.string().min(20).max(64) });
  app.put('/api/account/bot-logins/:address', async (req) => {
    const { address } = parse(addressParam, req.params);
    return account.setBotLogin(address, parse(z.object({ login: z.string().max(200), password: z.string().max(500).optional() }), req.body));
  });
  app.post('/api/account/bot-logins/:address/reveal', async (req) => {
    return account.revealBotLogin(parse(addressParam, req.params).address);
  });
  app.post('/api/account/bot-logins/:address/delete', async (req) => {
    return account.deleteBotLogin(parse(addressParam, req.params).address);
  });
  // nazwa i platforma portfela (null = usunięcie)
  const metaName = z.string().trim().max(60);
  const metaSource = z.string().regex(/^[a-z]{2,20}$/);
  app.put('/api/account/wallet-meta/:address', async (req) => {
    const { address } = parse(addressParam, req.params);
    const metaFomo = z.string().regex(FOMO_USER_RE, 'To nie wygląda na nazwę użytkownika fomo');
    return account.setWalletMeta(address, parse(z.object({ name: metaName.nullable().optional(), source: metaSource.nullable().optional(), fomoUser: metaFomo.nullable().optional() }), req.body));
  });
  app.post('/api/account/wallet-meta/import', async (req) => {
    const map = <T extends z.ZodTypeAny>(v: T) => z.record(z.string().min(20).max(64), v).refine((r) => Object.keys(r).length <= 500, 'Za dużo wpisów');
    return account.importWalletMeta(parse(z.object({ names: map(metaName), sources: map(metaSource) }), req.body));
  });
  app.post('/api/account/wallet-archive/:id/reveal', async (req) => {
    return { value: await account.revealArchived(parse(idParam, req.params).id) };
  });
  app.post('/api/account/wallet-archive/:id/delete', async (req) => {
    return account.deleteArchived(parse(idParam, req.params).id);
  });
  // dodatkowe portfele handlowe — zmiany zbioru portfeli tylko poza sesją live (kapitał sesji = suma ich sald)
  // hurtowe konta pump.fun (pary BNB + Solana, wyłączone) — osobna podzakładka „Wygenerowane” w karcie Pump.fun
  app.post('/api/account/trading-wallets/generate-pumpfun', async (req) => {
    const b = parse(z.object({ count: z.number().int().min(1).max(200), prefix: z.string().max(30).optional() }), req.body);
    assertNoLiveSession();
    const result = account.generatePumpfunAccounts(b.count, b.prefix);
    await wallet.refresh();
    return result;
  });
  app.post('/api/account/trading-wallets', async (req) => {
    const input = parse(
      z.object({
        kind: z.enum(['solana', 'evm']),
        source: z.enum(['generate', 'import']),
        privateKey: z.string().max(4096).optional(),
        label: z.string().max(40).optional(),
        tier: z.enum(WALLET_TIERS).optional(),
      }),
      req.body,
    );
    assertNoLiveSession();
    const result = account.addTradingWallet(input);
    await wallet.refresh();
    return result;
  });
  app.post('/api/account/trading-wallets/:id', async (req) => {
    // poziom (zwykły/premium) wolno zmieniać także w trakcie sesji — dotyczy tylko kolejnych zakupów
    const patch = parse(z.object({ label: z.string().max(40).optional(), enabled: z.boolean().optional(), tier: z.enum(WALLET_TIERS).optional() }), req.body);
    if (patch.enabled !== undefined) assertNoLiveSession();
    const updated = account.updateTradingWallet(parse(idParam, req.params).id, patch);
    void wallet.refresh();
    return updated;
  });
  app.post('/api/account/trading-wallets/:id/reveal', async (req) => {
    return { value: await account.revealTradingWallet(parse(idParam, req.params).id) };
  });
  app.post('/api/account/trading-wallets/:id/delete', async (req) => {
    assertNoLiveSession();
    const updated = await account.removeTradingWallet(parse(idParam, req.params).id);
    void wallet.refresh();
    return updated;
  });
  app.post('/api/account/secrets/:name/reveal', async (req: FastifyRequest) => {
    const { name } = req.params as { name: string };
    return { value: await account.reveal(name) };
  });
  app.post('/api/account/check', async () => account.checkStatus(ctx.rpc));
  app.get('/api/wallet', async () => wallet.state);
  app.post('/api/wallet/refresh', async () => {
    await wallet.refresh();
    return wallet.state;
  });

  // ---------- system ----------
  app.get('/api/system/health', async () => health.current);
  app.get('/api/system/errors', async (req) => {
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(2000).default(300) }), req.query);
    return repo.listErrors(q.limit);
  });
  app.post('/api/system/errors/ack', async () => {
    repo.acknowledgeErrors();
    return { ok: true };
  });
  app.post('/api/system/backup', async () => backup.backupNow());
  app.get('/api/system/backups', async () => backup.list());
  app.get('/api/system/queue', async () => ({ active: repo.countActiveOrders(), orders: queue.activeOrders(coordinator.activeSession()?.id ?? -1) }));
}
