import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fomoProfileUrl, parseFomoUser } from '../../../shared/fomoProfile.ts';
import type { AccountInfo, TokenInfo, WalletKind, WalletTier } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { addressUrl, chainName } from '../chains.ts';
import { ImagesEditor } from '../components/CalloutImages.tsx';
import { CalloutSectionCards, CalloutSectionHeader, useCalloutSections, type CalloutSectionsState } from '../components/CalloutSections.tsx';
import { DrawnText, TemplateBar, TemplatesEditor, useCalloutTemplates, type CalloutTemplatesState } from '../components/CalloutTemplates.tsx';
import { ExtLink } from '../components/ExtLink.tsx';
import { FomoPositionsPanel } from '../components/FomoPositionsPanel.tsx';
import { ActionButton, Badge, ConfirmModal, Dropdown, Empty, InfoTip, Modal, PageHeader, PageIcons, Panel, Toggle, useNow } from '../components/ui.tsx';
import { fmtSol, fmtUsd, shortAddr } from '../format.ts';
import { CALLOUT_TIER_LABEL, CALLOUT_TIER_RULES, FOMO_MIN_VISIBLE_USD, GMGN_MIN_HOLD_USD, tierAllowed, type CalloutTierRule } from '../../../shared/calloutPlatforms.ts';
import { loadNames, loadSources, SourceIcon, syncWalletMeta } from './Account.tsx';
import { openExternal } from '../openExternal.ts';
import { toast, useStore } from '../store.ts';

const DRAFT_KEY = 'soldesk.callout.draft';
const CA_KEY = 'soldesk.callout.ca';
const MANUAL_TIER_KEY = 'soldesk.callout.manualTier';
const POOL_CHAIN_KEY = 'soldesk.callout.poolChain';
const GROUPS_KEY = 'soldesk.callout.collapsedGroups';
const BAL_SORT_KEY = 'soldesk.callout.balSort';

/** Zakładki strony Callout (wybór zapamiętany w przeglądarce). */
type CalloutTab = 'auto' | 'fomo' | 'manual' | 'templates';
const CALLOUT_TABS: [CalloutTab, string][] = [
  ['auto', 'Auto-callouty'],
  ['fomo', 'FOMO pozycje'],
  ['manual', 'Ręczny callout'],
  ['templates', 'Szablony calloutów'],
];
const CALLOUT_TAB_KEY = 'soldesk.callout.tab';
function loadCalloutTab(): CalloutTab {
  const v = localStorage.getItem(CALLOUT_TAB_KEY);
  return CALLOUT_TABS.some(([id]) => id === v) ? (v as CalloutTab) : 'auto';
}

const CALLOUT_CSS = `
/* strona: zakładki po lewej, konta zawsze po prawej */
.co-page { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(400px, 1fr); gap: 16px; align-items: start; transition: grid-template-columns 0.2s; }
.co-page.side-closed { grid-template-columns: minmax(0, 1fr) 46px; }
.co-page.no-side { grid-template-columns: minmax(0, 1fr); }
/* zwinięty panel kont: pionowy pasek po prawej */
.co-side-strip { display: flex; align-items: center; gap: 10px; width: 100%; padding: 14px 18px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); color: var(--muted); cursor: pointer; }
.co-side-strip:hover { border-color: var(--line-2); color: var(--text); }
.co-side-strip-label, .co-side-strip-total { font-size: 12px; font-weight: 600; letter-spacing: 0.6px; text-transform: uppercase; }
.co-side-strip-total { font-family: var(--mono); font-weight: 500; text-transform: none; letter-spacing: 0; }
.co-side-strip .co-count { margin: 0; }
/* szablony calloutów: duże karty */
.co-sec-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 14px; }
.co-sec-card { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; min-height: 130px; padding: 18px 20px; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); color: var(--text); text-align: left; cursor: pointer; transition: border-color 0.12s, transform 0.12s; }
.co-sec-card:hover { border-color: var(--accent); transform: translateY(-1px); }
.co-sec-card.active { border-color: rgba(var(--accent-rgb), 0.6); }
.co-sec-card b { font-size: 19px; }
.co-sec-card-meta { color: var(--muted); font-size: 13.5px; }
.co-sec-card-go { margin-top: auto; color: var(--accent-text); font-size: 13px; font-weight: 600; }
.co-sec-card.new { align-items: center; justify-content: center; border-style: dashed; color: var(--muted); font-size: 15px; font-weight: 600; }
.co-sec-head { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.co-sec-head h2 { margin: 0 8px 0 4px; font-size: 22px; }
/* w szczegółach szablonu: lista na górze, narzędzia dodawania na dole */
.co-tpl-editor, .co-img-editor { display: flex; flex-direction: column; gap: 12px; }
.co-tpl-editor > .co-tpl-add, .co-img-editor > .co-img-drop { order: 2; }
.co-main { display: grid; gap: 16px; min-width: 0; }
.co-side { min-width: 0; position: sticky; top: 12px; }
@media (max-width: 1250px) { .co-page { grid-template-columns: minmax(0, 1fr); } .co-side { position: static; } }

/* ręczny callout: CA w sekcji Token, wiersze platform bez pól adresu */
.co-ca-row { display: flex; gap: 8px; }
.co-tier-pick { display: inline-flex; align-items: center; gap: 8px; }
.co-pool-chain { padding: 3px 9px; border: 1px solid var(--line-2); border-radius: 999px; font-size: 12px; font-weight: 600; color: var(--muted); }
.co-pool-chain.warn { border-color: rgba(245, 166, 35, 0.6); color: var(--amber); }
/* wybór konta: nazwa profilu, poziom, status, szukanie */
.acp { position: relative; flex: 1 1 auto; min-width: 0; }
.acp-btn { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 42px; padding: 5px 12px 5px 7px; border: 1px solid var(--line-2); border-radius: 10px; background: var(--bg-2); color: var(--text); font: inherit; text-align: left; cursor: pointer; transition: border-color 0.12s, box-shadow 0.12s; }
.acp-btn:hover:not(:disabled) { border-color: #cfcfcb; }
.acp.open .acp-btn { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.18); }
.acp-btn:disabled { cursor: not-allowed; opacity: 0.6; padding-left: 12px; }
.acp-chev { margin-left: auto; flex: none; color: var(--accent); transition: transform 0.15s; }
.acp.open .acp-chev { transform: rotate(180deg); }
.acp-av { flex: none; width: 30px; height: 30px; display: grid; place-items: center; border-radius: 8px; background: var(--panel-2); border: 1px solid var(--line-2); font-size: 13px; font-weight: 700; color: var(--muted); }
.acp-av.prem { border-color: rgba(var(--accent-rgb), 0.6); color: var(--accent-text); background: rgba(var(--accent-rgb), 0.1); }
.acp-av.dice { color: var(--accent-text); background: none; border: 0; }
.acp-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1 1 auto; }
.acp-name { display: flex; align-items: center; gap: 6px; min-width: 0; }
.acp-name b, .acp-main > b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
.acp-sub { font-size: 11.5px; color: var(--faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acp-tag { flex: none; padding: 1px 6px; border-radius: 5px; font-size: 10.5px; font-weight: 700; letter-spacing: 0.3px; background: rgba(var(--accent-rgb), 0.15); color: var(--accent-text); }
.acp-tag.pos { background: var(--green-bg); color: var(--green); }
.acp-notes { flex: none; margin-left: auto; font-size: 11.5px; color: var(--muted); white-space: nowrap; }
.acp-menu { position: absolute; top: calc(100% + 6px); left: 0; right: 0; z-index: 60; display: flex; flex-direction: column; border: 1px solid var(--line-2); border-radius: 12px; background: var(--panel-2); box-shadow: 0 18px 44px rgba(14, 14, 16, 0.12); overflow: hidden; }
.acp-search { margin: 8px; width: auto !important; }
.acp-list { max-height: 340px; overflow-y: auto; padding: 4px; }
.acp-item { display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 9px; border: 0; border-radius: 8px; background: none; color: var(--text); font: inherit; text-align: left; cursor: pointer; }
.acp-item:hover { background: var(--panel-2); }
.acp-item.on { background: rgba(var(--accent-rgb), 0.12); }
.acp-empty { padding: 14px; text-align: center; color: var(--muted); font-size: 13px; }
.co-ca-row input { flex: 1; min-width: 0; }
.co-token-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; font-size: 14px; }
.co-site-row { display: flex !important; align-items: center; gap: 8px; }
.co-site-row > select:first-child { flex: 1 1 auto; min-width: 0; }
.co-site-row .co-site-net { flex: 0 0 140px; }
.co-site-row .co-site-buy { flex: 0 0 130px; }
.co-site-row .co-act { flex: 0 0 120px; }

/* zakładki strony */
.co-tabs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.co-tab { display: flex; flex-direction: column; gap: 4px; padding: 12px 16px; border: 1px solid var(--line-2); border-radius: 12px; background: var(--panel); color: var(--muted); font: inherit; text-align: left; cursor: pointer; transition: border-color 0.12s, background 0.12s, color 0.12s; }
.co-tab b { font-size: 15px; color: var(--text); }
.co-tab:hover { border-color: #cfcfcb; }
.co-tab.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.08); box-shadow: 0 0 0 1px var(--accent) inset; }
.co-tab-meta { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; }
.co-state { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; color: var(--muted); }
.co-state.on { color: var(--green); }
.co-state.wait { color: var(--amber); }
.co-state-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--faint); flex: none; }
.co-state.on .co-state-dot, .co-state-dot.on { background: var(--green); box-shadow: 0 0 0 3px var(--green-bg); }
.co-state.wait .co-state-dot { background: #f5a623; }
.link-btn { padding: 0; border: 0; background: none; color: var(--accent-text); font: inherit; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
@media (max-width: 900px) { .co-tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); } }

/* zakładka Auto-callouty: ustawienia, pod nimi dziennik */
.co-auto { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
.co-auto-switch { display: flex; align-items: center; gap: 10px 18px; flex-wrap: wrap; padding-bottom: 14px; }
.co-field { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 8px 16px; padding: 14px 0; border-top: 1px solid var(--line); }
.co-field-label { padding-top: 6px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--faint); }
.co-field-body { display: grid; gap: 8px; min-width: 0; }
.co-target { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.co-ca-row { display: flex; gap: 8px; }
.co-ca-row input { flex: 1; min-width: 0; }
.co-auto-plats { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.co-auto-plat { display: flex; flex-direction: column; gap: 10px; padding: 12px; border: 1px solid var(--line-2); border-radius: 10px; background: var(--bg-2); opacity: 0.7; }
.co-auto-plat.on { opacity: 1; border-color: rgba(var(--accent-rgb), 0.45); }
.co-auto-plat-head { display: flex; align-items: center; gap: 9px; cursor: pointer; }
.co-auto-plat .co-site-buy { width: 130px; }
.co-auto-plat .co-auto-range { width: auto; max-width: 220px; }
.co-auto-plat .co-auto-range input { width: 52px; flex: none; }
.co-auto-tiers { align-self: flex-start; }
.co-auto-warn { color: var(--amber); }
.co-inline { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.co-rate { width: 76px; }
.co-log { position: relative; }
.co-log.open { max-height: 620px; overflow-y: auto; }
/* zwinięty i jest więcej wpisów: dół listy wygasa w tło panelu */
.co-log.more:not(.open)::after { content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 64px; background: linear-gradient(to bottom, transparent, var(--panel)); pointer-events: none; }
.co-log-toggle { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; padding: 9px 14px; border: 0; border-top: 1px solid var(--line); background: transparent; color: var(--muted); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
.co-log-toggle:hover { color: var(--text); background: var(--panel-2); }
.co-log-arrow { display: inline-block; font-size: 14px; transition: transform 0.15s; }
.co-log-arrow.up { transform: rotate(180deg); }
.co-log-row { display: grid; grid-template-columns: 70px 18px minmax(80px, 140px) minmax(0, 1fr); align-items: center; gap: 10px; padding: 8px 14px; border-top: 1px solid var(--line); font-size: 13px; }
.co-log-row:first-child { border-top: 0; }
.co-log-row.ok .co-log-msg { color: var(--green); }
.co-log-row.warn .co-log-msg { color: var(--amber); }
.co-log-acc { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.co-log-msg { min-width: 0; }
@media (max-width: 1100px) { .co-auto { grid-template-columns: minmax(0, 1fr); } .co-auto-plats { grid-template-columns: minmax(0, 1fr); } }

/* zakładka Ręczny callout: treść | publikacja */
.co-manual { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
.co-sec-note { margin-top: 10px; }
@media (max-width: 1100px) { .co-manual { grid-template-columns: minmax(0, 1fr); } }

/* zakładka Szablony i zdjęcia */
.co-templates { display: grid; gap: 16px; }
.co-templates .co-sec-bar { margin-top: 0; }
.co-two { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.co-two .co-tpl-list { max-height: 560px; }
.co-two .co-img-grid { max-height: 560px; }
@media (max-width: 1100px) { .co-two { grid-template-columns: minmax(0, 1fr); } }

.co-top { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(300px, 1fr); gap: 16px; align-items: start; }
.co-sec + .co-sec { margin-top: 24px; }
.co-label { display: flex; align-items: center; gap: 9px; margin-bottom: 11px; font-size: 12.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.6px; color: var(--muted); }
.co-step { width: 22px; height: 22px; display: grid; place-items: center; border-radius: 50%; background: var(--blue-bg); color: var(--accent-text); font-size: 12px; font-weight: 700; letter-spacing: 0; }

/* krok 1: token */
.co-token { display: flex; align-items: center; gap: 14px; padding: 13px 15px; margin-bottom: 10px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg-2); }
.co-token-ico { flex: none; width: 46px; height: 46px; display: grid; place-items: center; overflow: hidden; border-radius: 50%; background: var(--panel-2); border: 1px solid var(--line-2); color: var(--muted); font-weight: 700; font-size: 18px; }
.co-token-ico img { width: 100%; height: 100%; object-fit: cover; }
.co-token-info { flex: 1; min-width: 0; }
.co-token-name { font-size: 17px; }
.co-token-addr { margin-top: 3px; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.co-token-input { width: 100%; }

/* krok 2: tekst */
.co-editor { border: 1px solid var(--line-2); border-radius: 12px; background: var(--bg-2); overflow: hidden; transition: border-color 0.12s, box-shadow 0.12s; }
.co-editor:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.18); }
.co-editor textarea, .co-editor textarea:focus { display: block; min-height: 150px; padding: 16px 18px; border: 0; border-radius: 0; background: transparent; box-shadow: none; font-size: 16px; line-height: 1.55; }
.co-editor-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; margin-top: 12px; font-size: 13.5px; }

/* szablony i losowanie */
.co-tpl-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; margin-top: 10px; }
.co-tpl-toggle { display: inline-flex; align-items: center; padding: 5px 12px 5px 6px; border: 1px solid var(--line-2); border-radius: 20px; background: var(--panel-2); font-size: 13px; font-weight: 600; color: var(--muted); transition: border-color 0.12s, color 0.12s; }
.co-tpl-toggle:hover { border-color: #cfcfcb; color: var(--text); }
.co-tpl-toggle:has(input:checked) { border-color: rgba(var(--accent-rgb), 0.5); color: var(--accent-text); }
.big-ui .co-tpl-toggle .toggle .track { width: 34px; height: 19px; }
.big-ui .co-tpl-toggle .toggle .track::after { width: 15px; height: 15px; }
.big-ui .co-tpl-toggle .toggle input:checked + .track::after { transform: translateX(15px); }
.co-tpl-note { flex-basis: 100%; }
.co-tpl-add { display: grid; gap: 10px; justify-items: start; }
.co-tpl-add textarea { width: 100%; }
.co-tpl-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-top: 6px; border-top: 1px solid var(--line); }
.co-tpl-list { display: grid; gap: 8px; max-height: 320px; overflow: auto; }
.co-tpl-item { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg-2); }
.co-tpl-item .co-tpl-body { flex: 1; min-width: 0; }
.co-tpl-body { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; }
.co-img-drop { display: grid; gap: 10px; justify-items: center; padding: 22px 16px; margin-bottom: 14px; border: 2px dashed var(--line-2); border-radius: 12px; background: var(--bg-2); text-align: center; transition: border-color 0.12s, background 0.12s; }
.co-img-drop.over { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.08); }
.co-img-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 360px; overflow: auto; padding-top: 8px; }
.co-img-item { position: relative; aspect-ratio: 1; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; background: var(--bg-2); }
.co-img-item img { width: 100%; height: 100%; object-fit: cover; display: block; }
.co-img-del { position: absolute; right: 6px; bottom: 6px; }
.co-tpl-drawn { display: grid; gap: 8px; justify-items: start; margin-bottom: 12px; padding: 12px 14px; border: 1px solid var(--line-2); border-radius: 10px; background: var(--bg-2); }

/* krok 3: trzy sposoby publikacji */
.co-actions { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.co-actions .co-act { flex-direction: column; align-items: flex-start; justify-content: flex-start; gap: 2px; padding: 13px 16px; border-radius: 12px; white-space: normal; text-align: left; }
.co-act-title { font-size: 15px; font-weight: 700; }
.co-act-sub { font-size: 12.5px; font-weight: 500; line-height: 1.35; opacity: 0.78; }

/* portfele w panelu — układ zależy od szerokości SAMEGO panelu (container query), nie okna: przy szerokim oknie
   panel bywa wąską prawą kolumną i tabela z wieloma kolumnami się w nim nie mieściła */
.co-wallets { container-type: inline-size; min-width: 0; }
.co-w-head { flex-wrap: wrap; gap: 10px; }
.co-w-head .row { flex-wrap: wrap; }
.co-count { margin-left: 8px; padding: 2px 9px; border-radius: 20px; background: rgba(127, 139, 156, 0.13); color: var(--text); font-size: 12px; letter-spacing: 0; }
.co-w-head .co-w-search { width: 250px; max-width: 100%; padding: 7px 11px; font-size: 13.5px; }
.co-w-toggle { display: inline-flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; cursor: pointer; }
.co-w-toggle:hover { color: var(--text); }
.co-wallets .co-w-head .co-w-chev { margin: 0; transition: transform 0.15s; }
.co-wallets.closed .co-w-head .co-w-chev { transform: rotate(-90deg); }
.co-wallets.closed .co-w-head { border-bottom: 0; }
.co-w-unit { display: inline-flex; align-items: center; gap: 10px; margin-right: auto; }
.co-w-total { font-family: var(--mono); font-size: 13px; color: var(--muted); white-space: nowrap; }
.co-w-filters { display: grid; gap: 8px; padding: 10px 16px 12px; border-bottom: 1px solid var(--line); }
.co-w-frow { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 18px; }
.co-w-fgroup { display: inline-flex; align-items: center; gap: 8px; white-space: nowrap; }
.co-w-fright { margin-left: auto; }
.co-w-flabel { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--faint); cursor: default; }
/* sekcje platform: osobne karty z odstępem, nagłówek zwija sekcję */
.co-w-groups { display: grid; gap: 14px; padding: 14px; }
.co-w-group { border: 1px solid var(--line-2); border-radius: 12px; background: var(--bg-2); overflow: hidden; }
.co-w-ghead { display: flex; align-items: center; gap: 10px; width: 100%; padding: 12px 16px; border: 0; border-bottom: 1px solid var(--line); background: var(--panel-2); color: var(--text); text-align: left; cursor: pointer; }
.co-w-group.closed .co-w-ghead { border-bottom: 0; }
.co-w-ghead:hover { background: var(--panel-2); }
.co-w-gname { font-size: 15px; font-weight: 700; margin-right: 4px; }
.co-w-gpill { padding: 2px 9px; border-radius: 999px; background: rgba(127, 139, 156, 0.13); color: var(--muted); font-size: 11.5px; font-weight: 600; white-space: nowrap; }
.co-w-gpill.on { background: rgba(25, 195, 125, 0.12); color: var(--green); }
.co-w-chev { margin-left: auto; flex: none; color: var(--faint); transition: transform 0.15s; }
.co-w-group.closed .co-w-chev { transform: rotate(-90deg); }
.co-w-row { display: grid; grid-template-columns: 22px minmax(150px, 1fr) 250px 110px 170px; grid-template-areas: 'av who state bal act'; align-items: center; gap: 6px 14px; padding: 9px 16px; }
.co-w-row + .co-w-row { border-top: 1px solid rgba(127, 139, 156, 0.1); }
.co-w-row:hover { background: var(--bg-2); }
.co-w-row.off { opacity: 0.6; }
.co-w-av { grid-area: av; display: grid; place-items: center; }
.co-w-noplat { width: 20px; height: 20px; display: grid; place-items: center; border: 1px dashed var(--line-2); border-radius: 6px; color: var(--faint); font-size: 11px; }
.co-w-who { grid-area: who; min-width: 0; }
.co-w-name { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 14px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.co-w-off { padding: 0 6px; border-radius: 4px; background: var(--panel-2); color: var(--faint); font-size: 10.5px; font-weight: 600; }
.co-w-addrs { display: flex; flex-wrap: wrap; gap: 2px 12px; margin-top: 2px; }
.co-w-addr { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
.co-w-chain { flex: none; padding: 0 5px; border-radius: 4px; background: var(--panel-2); color: var(--muted); font-size: 10px; font-weight: 700; }
.co-w-copy { padding: 0; border: 0; background: none; color: var(--muted); font-size: 12px; cursor: copy; }
.co-w-copy:hover { color: var(--text); }
.co-w-exp { color: var(--faint); font-size: 11px; text-decoration: none; }
.co-w-exp:hover { color: var(--accent-text); }
.co-w-state { grid-area: state; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.co-w-state .btn-sm { padding: 3px 10px; font-size: 12px; }
.co-w-bal { grid-area: bal; text-align: right; font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 13px; white-space: nowrap; }
.co-w-bal > div + div { margin-top: 2px; }
.co-w-actions { grid-area: act; display: flex; justify-content: flex-end; gap: 4px; }
.co-w-link { padding: 4px 8px; border: 1px solid transparent; border-radius: 7px; background: none; color: var(--muted); font-size: 12px; font-weight: 600; white-space: nowrap; cursor: pointer; }
.co-w-link:hover { border-color: var(--line-2); background: var(--panel-2); color: var(--text); }
.co-w-actions .btn.co-w-link { min-height: 0; height: auto; padding: 4px 9px; font-size: 12px; line-height: 1.3; border-radius: 7px; box-shadow: none; }
.co-w-x { color: var(--text); border-color: var(--line-2); }
@container (max-width: 800px) {
  .co-w-row { grid-template-columns: 22px minmax(0, 1fr) auto; grid-template-areas: 'av who bal' '. state act'; }
}

/* publikacja: jedna zwarta karta na platformę — nagłówek + wiersz konto · token · kwota · przycisk */
.co-label-note { margin-left: auto; font-size: 12px; font-weight: 500; text-transform: none; letter-spacing: 0; color: var(--faint); }
.co-sites { display: grid; gap: 10px; container-type: inline-size; }
.co-site { display: grid; gap: 10px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg-2); transition: border-color 0.12s; }
.co-site:hover { border-color: var(--line-2); }
.co-site-head { display: flex; align-items: center; gap: 9px; font-size: 14.5px; }
.co-site-count { margin-left: auto; font-size: 12px; color: var(--faint); }
.co-site-count.on { color: var(--green); }
.co-site-row { display: grid; grid-template-columns: minmax(150px, 1fr) minmax(180px, 1.5fr) 130px 110px; align-items: center; gap: 8px; }
.co-site-row > select, .co-site-row > input { min-width: 0; width: 100%; padding-top: 8px; padding-bottom: 8px; }
.co-site-chain { display: flex; gap: 8px; min-width: 0; }
.co-site-chain input { flex: 1; min-width: 0; }
.co-site-chain select { flex: none; width: 120px; }
.co-site-chain.wide { grid-column: span 2; }
.co-site-buy { display: inline-flex; align-items: center; gap: 6px; padding: 0 4px 0 10px; border: 1px solid var(--line-2); border-radius: 8px; background: var(--panel); cursor: help; }
.co-site-buy span { color: var(--muted); font-size: 12px; font-weight: 600; white-space: nowrap; }
.co-site-buy input, .co-site-buy input:focus { width: 100%; min-width: 0; padding: 7px 6px; border: 0; background: transparent; box-shadow: none; text-align: right; }
.co-site-row .co-act { padding: 8px 16px; }
.co-site-row .co-act:hover:not(:disabled) { border-color: var(--accent); color: var(--accent-text); }
.co-site-warn { color: var(--amber); }
@container (max-width: 640px) {
  .co-site-row { grid-template-columns: minmax(0, 1fr) 110px; }
  .co-site-row > :nth-child(1), .co-site-row > :nth-child(2) { grid-column: 1 / -1; }
}
/* opublikuj wszędzie: lista platform z wylosowanymi tekstami i wynikami */
.co-publish-all { display: grid; gap: 10px; margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line); }
.co-publish-all .co-act { flex-direction: column; gap: 2px; padding: 12px 16px; border-radius: 12px; white-space: normal; }
.co-pa-opts { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; }
.co-pa-list { display: grid; gap: 12px; margin-bottom: 12px; }
.co-pa-item { display: grid; gap: 8px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg-2); }
.co-pa-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.co-pa-foot { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.co-pa-ok { color: #19c37d; }

/* selektor bota w publikacji */
.co-bot-select { width: 100%; margin-bottom: 12px; }

@media (max-width: 1250px) {
  .co-top { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 820px) {
  .co-w-head .co-w-search { width: 100%; }
}
`;

// Typy stanu logowania (zgodne z backendem)
type PumpLoginState = 'logged_in' | 'logged_out' | 'terms' | 'verification' | 'unknown' | 'closed';
interface PumpLoginStatus {
  state: PumpLoginState;
  account: string | null;
  message: string;
  /** konto działa w tle (bez okna) po ręcznym zalogowaniu */
  background?: boolean;
}

type LoginTone = 'green' | 'red' | 'amber' | 'gray';
const LOGIN_LABEL: Record<PumpLoginState, [string, LoginTone]> = {
  logged_in: ['Zalogowany', 'green'],
  logged_out: ['Niezalogowany', 'red'],
  terms: ['Zaakceptuj regulamin w oknie', 'amber'],
  verification: ['Weryfikacja Cloudflare w oknie', 'amber'],
  unknown: ['Nieznany stan', 'amber'],
  closed: ['Okno zamknięte', 'gray'],
};

/** Wybór „Losowe” w liście kont: konkretne konto losujemy dopiero w chwili publikacji, osobno przy każdym poście. */
const RANDOM_ACCOUNT = '*';
const RANDOM_LABEL = 'losowe konto';
/** „Losowe” bierze tylko portfele z saldem > 0; saldo jeszcze nieznane (null) nie wyklucza portfela. */
/**
 * Jeden wpis na profil: portfele tej samej platformy pod tą samą nazwą to jedno konto (np. FOMO: portfel Solany i BNB
 * jednego profilu). Z grupy zostaje portfel o najwyższym `score` (np. zalogowany i z sieci tokena); kolejność — jak
 * pierwszego portfela grupy.
 */
/** 1 konto, 2–4 konta, 5 kont (12–14 kont) */
function kontLabel(n: number): string {
  if (n === 1) return 'konto';
  const d = n % 10;
  const t = n % 100;
  return d >= 2 && d <= 4 && (t < 12 || t > 14) ? 'konta' : 'kont';
}

function onePerProfile(addresses: string[], nameOf: (a: string) => string, score: (a: string) => number): string[] {
  const best = new Map<string, string>();
  const order: string[] = [];
  for (const a of addresses) {
    const key = nameOf(a).toLowerCase();
    const cur = best.get(key);
    if (cur === undefined) order.push(key);
    if (cur === undefined || score(a) > score(cur)) best.set(key, a);
  }
  return order.map((k) => best.get(k)!);
}

function fundedOnly(addresses: string[], unfunded?: Set<string>): string[] {
  return unfunded ? addresses.filter((a) => !unfunded.has(a.toLowerCase())) : addresses;
}
/**
 * Tylko portfele, którymi handluje bieżąca sesja (jej poziom: zwykłe albo premium) — w sesji premium „Losowe” bierze
 * wyłącznie konta premium. Null = brak sesji (bez ograniczenia).
 */
function inSession(addresses: string[], sessionWallets: Set<string> | null): string[] {
  return sessionWallets ? addresses.filter((a) => sessionWallets.has(a.toLowerCase())) : addresses;
}
/** Z podanych adresów zostają tylko te, które mają TERAZ otwartą pozycję w tokenie bieżącej sesji (serwer: `/api/callout/open-wallets`). */
function withOpenPosition(addresses: string[], openWallets: Set<string>): string[] {
  return addresses.filter((a) => openWallets.has(a.toLowerCase()));
}
/**
 * „Losowe”: dowolne zalogowane konto z saldem — pozycji nie trzeba czekać, serwer przy publikacji sam ją otwiera
 * (zakup pod callout, sprzedaż z portfela zablokowana do publikacji). Konta z pozycją mają pierwszeństwo tylko dlatego,
 * że nic nie trzeba kupować.
 */
function pickRandomAccount(loggedIn: string[], unfunded: Set<string> | undefined, sessionWallets: Set<string> | null = null): string | null {
  const pool = fundedOnly(inSession(loggedIn, sessionWallets), unfunded);
  return pool[Math.floor(Math.random() * pool.length)] ?? null;
}
/** Saldo BNB (w USD) portfela EVM konta o tej samej nazwie co dany adres — FOMO dosyła z niego USDC przy zakupie. */
function useBnbUsdOf(names: Record<string, string>): (address: string) => number | null {
  const extra = useStore((s) => s.wallet.extra);
  return useMemo(() => {
    const byName = new Map<string, number>();
    for (const x of extra) {
      if (x.kind !== 'evm' || x.nativeBalance === null || !((x.nativeUsd ?? 0) > 0)) continue;
      const n = (x.label || names[x.address.toLowerCase()] || '').trim().toLowerCase();
      if (n) byName.set(n, Math.max(byName.get(n) ?? 0, x.nativeBalance * (x.nativeUsd ?? 0)));
    }
    return (address: string) => {
      const n = (names[address.toLowerCase()] ?? '').trim().toLowerCase();
      return n ? (byName.get(n) ?? null) : null;
    };
  }, [extra, names]);
}
/** Adresy (małymi literami) portfeli, których saldo jest znane i wynosi 0. */
function useUnfunded(): Set<string> {
  const extra = useStore((s) => s.wallet.extra);
  return useMemo(() => new Set(extra.filter((x) => x.nativeBalance !== null && x.nativeBalance <= 0).map((x) => x.address.toLowerCase())), [extra]);
}
/** Ref zawsze zsynchronizowany z aktualną wartością — do odczytu w pętlach `async` (np. czekanie na pozycję), gdzie
 *  domknięcie ze starego renderu miałoby nieaktualne dane. */
function useLiveRef<T>(value: T): { current: T } {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}
/** Wybór konta po zmianie listy zalogowanych: wylogowane → odznaczone; brak wyboru → „Losowe” (gdy kont jest kilka) albo jedyne konto. */
function nextAccountChoice(choice: string | null, loggedIn: string[]): string | null {
  if (loggedIn.length === 0) return null;
  if (choice === RANDOM_ACCOUNT || (choice && loggedIn.includes(choice))) return choice;
  return loggedIn.length > 1 ? RANDOM_ACCOUNT : loggedIn[0]!;
}

// Platforma portfela (Konta → platforma): każdy portfel loguje się tylko na swoją
type PlatformId = 'pumpfun' | 'gmgn' | 'fomo';
const PLATFORM_LABEL: Record<PlatformId, string> = { pumpfun: 'pump.fun', gmgn: 'GMGN', fomo: 'FOMO' };
function platformOf(sources: Record<string, string>, address: string): PlatformId | null {
  const s = sources[address.toLowerCase()];
  return s === 'pumpfun' || s === 'gmgn' || s === 'fomo' ? s : null;
}

// Strony z kontem na portfel: GMGN i FOMO (zgodne z backendem: services/siteCalloutBrowser.ts)
type SiteId = 'gmgn' | 'fomo';
type SiteLoginState = 'logged_in' | 'logged_out' | 'verification' | 'unknown' | 'closed';
interface SiteLoginStatus {
  state: SiteLoginState;
  message: string;
  background?: boolean;
  /** saldo konta na stronie w USD (fomo: „$1,20 cash”) */
  cashUsd?: number | null;
}
type SiteLogins = Record<SiteId, Record<string, SiteLoginStatus>>;
interface SiteDef {
  id: SiteId;
  name: string;
  /**
   * Sieci EVM do wyboru przy adresie 0x… (pierwsza = domyślna) i jak strona oznacza je w linku do tokena — wtedy sieć
   * bierzemy z wklejonego linku. Adres Solany nie wymaga wyboru.
   */
  evmChains: { value: string; label: string }[];
  linkChain: RegExp;
  links: string;
  /** fomo: Thesis wymaga pozycji w tokenie — bot kupuje ją za tę kwotę (USD), jeśli konto jej nie ma; def — kwota domyślna */
  buy?: { min: number; max: number; def: number };
}
const SITES: SiteDef[] = [
  {
    id: 'gmgn',
    name: 'GMGN',
    evmChains: [
      { value: 'bsc', label: 'BSC' },
      { value: 'eth', label: 'ETH' },
      { value: 'base', label: 'Base' },
    ],
    linkChain: /gmgn\.ai\/(bsc|eth|base)\/token\//i,
    links: 'gmgn.ai, pump.fun, DexScreener',
  },
  {
    id: 'fomo',
    name: 'FOMO',
    // nazwy jak w adresach fomo: fomo.family/tokens/<sieć>/<adres> (BNB Chain to „bnb”)
    evmChains: [
      { value: 'bnb', label: 'BNB Chain' },
      { value: 'base', label: 'Base' },
      { value: 'ethereum', label: 'Ethereum' },
      { value: 'monad', label: 'Monad' },
    ],
    linkChain: /fomo\.family\/tokens\/(bnb|base|ethereum|monad)\//i,
    links: 'fomo.family, pump.fun, GMGN, DexScreener',
    // FOMO pokazuje thesis w feedzie tokena dopiero od ok. $10 pozycji — mniej to praktycznie niewidoczny callout
    buy: { min: FOMO_MIN_VISIBLE_USD, max: 100, def: 12 },
  },
];
const SITE_LABEL: Record<SiteLoginState, [string, LoginTone]> = {
  logged_in: ['Zalogowany', 'green'],
  logged_out: ['Niezalogowany', 'red'],
  verification: ['Weryfikacja Cloudflare w oknie', 'amber'],
  unknown: ['Nieznany stan', 'amber'],
  closed: ['Okno zamknięte', 'gray'],
};
type CalloutResult = { status: 'ready' | 'unconfirmed' | 'login_required' | 'partial' | 'no_funds' | 'no_position' | 'duplicate'; message: string };
const resultTone = (s: CalloutResult['status']) => (s === 'ready' ? 'ok' : s === 'no_funds' || s === 'no_position' ? 'error' : 'warn') as 'ok' | 'error' | 'warn';
/** Jedna platforma w „Opublikuj wszędzie”: konto i token wybrane w jej sekcji, publikacja podanego tekstu. */
interface PublishJob {
  platform: string;
  account: string;
  token: string;
  /** zakup pozycji, jeśli konto jej nie ma (FOMO, pump.fun) */
  buyNote: string | null;
  run: (text: string) => Promise<CalloutResult>;
}
const usd = (n: number) => `$${n.toFixed(2)}`;
/** pump.fun: callout tylko z portfela, który ma co najmniej tyle (USD) tokena (zgodne z serwerem) */
const PUMP_MIN_POSITION = 1;
const PUMP_DEFAULT_BUY = 2;
const PUMP_MAX_BUY = 100;

export function Callout() {
  const sessionToken = useStore((s) => s.token);

  // token: zawsze ten z bieżącej sesji (jedyny dostępny w Callout)
  const token = sessionToken;

  const [draft, setDraft] = useState(() => localStorage.getItem(DRAFT_KEY) ?? '');
  useEffect(() => localStorage.setItem(DRAFT_KEY, draft), [draft]);

  const hasText = draft.trim().length > 0;
  const finalText = draft.trim();
  // ręczny callout: jeden CA dla wszystkich platform — wklejony albo (gdy pole puste) token bieżącej sesji
  const [caInput, setCaInput] = useState(() => localStorage.getItem(CA_KEY) ?? '');
  useEffect(() => localStorage.setItem(CA_KEY, caInput), [caInput]);
  const manualToken = caInput.trim() || token?.address || '';
  const pumpToken = manualToken;
  // nazwa i symbol wklejonego CA (DexScreener przez serwer), żeby było widać, na jaki token idzie callout
  const [caInfo, setCaInfo] = useState<{ input: string; token: TokenInfo | null; error: string | null } | null>(null);
  useEffect(() => {
    const input = caInput.trim();
    if (!input) return setCaInfo(null);
    const t = setTimeout(() => {
      api
        .get<TokenInfo>(`/api/token/resolve?address=${encodeURIComponent(input)}`)
        .then((tk) => setCaInfo({ input, token: tk, error: null }))
        .catch((e) => setCaInfo({ input, token: null, error: (e as Error).message }));
    }, 600);
    return () => clearTimeout(t);
  }, [caInput]);
  const shownToken = caInput.trim() ? (caInfo?.input === caInput.trim() ? caInfo.token : null) : token;
  const sections = useCalloutSections();
  const refreshSections = () => sections.reload().catch(() => undefined);
  const activeSection = sections.sections.find((x) => x.id === sections.active);
  const [tab, setTabState] = useState<CalloutTab>(loadCalloutTab);
  const setTab = (t: CalloutTab) => {
    setTabState(t);
    localStorage.setItem(CALLOUT_TAB_KEY, t);
  };
  const auto = useAutoStatus();
  const templates = useCalloutTemplates(shownToken ?? null, sections.active, refreshSections);

  // ----- STANY DLA WIELU BOTÓW -----
  const [botsLogin, setBotsLogin] = useState<{ address: string; status: PumpLoginStatus; lastChecked: number | null }[]>([]);
  const [selectedBot, setSelectedBot] = useState<string | null>(null);
  // pump.fun: gdy działa sesja — zawsze token sesji; bez sesji token wkleja użytkownik
  // pump.fun wymaga co najmniej $1 tokena w portfelu, żeby opublikować callout — bez tego bot najpierw kupuje
  const [pumpBuyInput, setPumpBuyInput] = useState(String(PUMP_DEFAULT_BUY));
  const pumpBuyUsd = Number(pumpBuyInput.replace(',', '.'));
  const pumpBuyError =
    !Number.isFinite(pumpBuyUsd) || pumpBuyUsd < PUMP_MIN_POSITION
      ? `Minimum ${usd(PUMP_MIN_POSITION)} — inaczej pump.fun nie pozwoli opublikować calloutu`
      : pumpBuyUsd > PUMP_MAX_BUY
        ? `Maksymalnie ${usd(PUMP_MAX_BUY)} na jeden zakup`
        : null;
  const [confirmingPump, setConfirmingPump] = useState(false);
  // tekst, który idzie na pump.fun: z pola albo wylosowany z szablonów (ustalany przy otwarciu potwierdzenia)
  const [pumpText, setPumpText] = useState('');
  // losujemy z szablonów, gdy włączone „Losuj przed każdym postem” ALBO pole tekstu jest puste (wtedy „Losuj” wciska się sam)
  const pumpDraws = templates.random || (!hasText && templates.usable(pumpToken).length > 0);
  const pumpHasText = pumpDraws ? templates.usable(pumpToken).length > 0 : hasText;
  const askPump = () => {
    const text = pumpDraws ? templates.draw(pumpToken) : finalText;
    if (!text) return;
    setPumpText(text);
    setConfirmingPump(true);
  };

  // pobranie listy portfeli
  const wallet = useStore((s) => s.wallet);
  const unfunded = useUnfunded();
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<AccountInfo>('/api/account')
      .then(syncWalletMeta)
      .then(setAccount)
      .catch((e) => setAccountError((e as Error).message));
  }, []);

  const botAddresses = useMemo(() => {
    if (!account) return [];
    return (account.tradingWallets ?? []).map((w) => w.address);
  }, [account]);

  // każdy portfel ma przypisaną jedną platformę (Konta → platforma) — logujemy go tylko tam
  // przeliczane po wczytaniu konta — syncWalletMeta odświeża kopię w localStorage
  const names = useMemo(() => {
    const out: Record<string, string> = { ...loadNames() };
    // nazwa profilu tak, jak jest zapisana w zakładce Konta (etykieta portfela) — ma pierwszeństwo
    for (const w of account?.tradingWallets ?? []) if (w.label) out[w.address.toLowerCase()] = w.label;
    return out;
  }, [account]);
  const sources = useMemo(loadSources, [account]);
  const byPlatform = useMemo(() => {
    const out: Record<PlatformId, string[]> = { pumpfun: [], gmgn: [], fomo: [] };
    for (const a of botAddresses) {
      const p = platformOf(sources, a);
      if (p) out[p].push(a);
    }
    return out;
  }, [botAddresses, sources]);
  const pumpAddresses = byPlatform.pumpfun;

  // portfele z TERAZ otwartą pozycją w tokenie bieżącej sesji — pozycje otwierają/zamykają się w losowych momentach
  // (silnik handlowy), więc „losowe konto” sprawdza to na nowo przy każdej publikacji, nie tylko przy renderze
  const [openWallets, setOpenWallets] = useState<Set<string>>(new Set());
  /** portfele bieżącej sesji (jej poziom: zwykłe albo premium); null = brak sesji */
  const [sessionWallets, setSessionWallets] = useState<Set<string> | null>(null);
  const sessionWalletsRef = useLiveRef(sessionWallets);
  useEffect(() => {
    if (botAddresses.length === 0) return;
    let inFlight = false;
    const poll = () => {
      if (inFlight) return;
      inFlight = true;
      api
        .get<{ addresses: string[]; sessionAddresses?: string[] | null }>('/api/callout/open-wallets')
        .then((r) => {
          setOpenWallets(new Set(r.addresses));
          setSessionWallets(r.sessionAddresses ? new Set(r.sessionAddresses) : null);
        })
        .catch(() => {})
        .finally(() => { inFlight = false; });
    };
    poll();
    const interval = setInterval(poll, 3000);
    return () => clearInterval(interval);
  }, [botAddresses.join(',')]);

  useEffect(() => {
    if (pumpAddresses.length === 0) return;
    api
      .get<{ address: string; status: PumpLoginStatus }[]>(`/api/callout/bots-login?addrs=${pumpAddresses.join(',')}`)
      .then((list) => {
        const now = Date.now();
        setBotsLogin(list.map((item) => ({ ...item, lastChecked: now })));
      })
      .catch(() => {});
  }, [pumpAddresses.join(',')]);

  useEffect(() => {
    if (pumpAddresses.length === 0) return;
    let inFlight = false;
    const interval = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      api
        .get<{ address: string; status: PumpLoginStatus }[]>(`/api/callout/bots-login?addrs=${pumpAddresses.join(',')}`)
        .then((list) => {
          const now = Date.now();
          setBotsLogin((prev) => {
            const updated = [...prev];
            for (const item of list) {
              const idx = updated.findIndex((b) => b.address === item.address);
              if (idx >= 0) {
                updated[idx] = { ...updated[idx], status: item.status, lastChecked: now };
              } else {
                updated.push({ address: item.address, status: item.status, lastChecked: now });
              }
            }
            return updated;
          });
        })
        .catch(() => {})
        .finally(() => { inFlight = false; });
    }, 4000);
    return () => clearInterval(interval);
  }, [pumpAddresses.join(',')]);

  const loginBot = async (address: string) => {
    try {
      const status = await api.post<PumpLoginStatus>('/api/callout/bot-login', { address });
      setBotsLogin((prev) => {
        const idx = prev.findIndex((b) => b.address === address);
        const now = Date.now();
        if (idx >= 0) {
          const updated = [...prev];
          updated[idx] = { address, status, lastChecked: now };
          return updated;
        } else {
          return [...prev, { address, status, lastChecked: now }];
        }
      });
      if (status.state === 'logged_in') {
        toast(`Zalogowano na pump.fun jako ${status.account || 'nieznane konto'}`, 'ok');
      } else if (status.state === 'logged_out') {
        toast('Okno Chrome otwarte – zaloguj się ręcznie (Sign in → Google). Po zalogowaniu okno samo się zamknie, a konto będzie działać w tle.', 'info', 10000);
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  /** Publikacja na pump.fun z wybranego konta — zwraca wynik (używane przez przycisk sekcji i „Opublikuj wszędzie”). */
  const publishPump = async (text: string): Promise<CalloutResult> => {
    // „Losowe konto”: dowolne zalogowane z saldem — serwer sam otworzy pozycję pod callout (patrz `pickRandomAccount`)
    const addr = selectedBot === RANDOM_ACCOUNT ? pickRandomAccount(loggedInBotAddrsRef.current, unfundedRef.current, sessionWalletsRef.current) : selectedBot;
    if (!addr) {
      return {
        status: 'partial',
        message:
          selectedBot === RANDOM_ACCOUNT
            ? 'Żadne zalogowane konto pump.fun z portfeli tej sesji (zwykłe/premium) nie ma SOL na portfelu.'
            : 'Nie wybrano konta pump.fun.',
      };
    }
    const status = await api.post<PumpLoginStatus>('/api/callout/bot-login', { address: addr });
    if (status.state !== 'logged_in') return { status: 'login_required', message: status.message };
    await navigator.clipboard.writeText(text).catch(() => undefined);
    // token wkleja użytkownik (adres albo link) — serwer wyciąga z niego adres Solany
    const r = await api.post<CalloutResult>('/api/callout/open-pump', {
      text,
      tokenAddress: pumpToken.trim() || null,
      botAddress: addr,
      buyUsd: pumpBuyUsd,
    });
    if (r.status === 'login_required') {
      setBotsLogin((prev) => prev.map((b) => (b.address === addr ? { ...b, status: { state: 'logged_out', account: null, message: r.message } } : b)));
    }
    return selectedBot === RANDOM_ACCOUNT ? { ...r, message: `${names[addr.toLowerCase()] ?? `Bot ${addr.slice(0, 4)}`}: ${r.message}` } : r;
  };

  const insertInPump = async () => {
    try {
      const r = await publishPump(pumpText);
      toast(r.message, resultTone(r.status), 12000);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  // zadania publikacji z sekcji GMGN i FOMO (konto, token, kwota) — do „Opublikuj wszędzie”
  const [siteJobs, setSiteJobs] = useState<Partial<Record<SiteId, PublishJob>>>({});
  const registerJob = useCallback((id: SiteId, job: PublishJob | null) => {
    setSiteJobs((prev) => {
      const next = { ...prev };
      if (job) next[id] = job;
      else delete next[id];
      return next;
    });
  }, []);
  const pumpJob: PublishJob | null =
    selectedBot && pumpToken.trim() && !pumpBuyError
      ? {
          platform: 'pump.fun',
          account: selectedBot === RANDOM_ACCOUNT ? RANDOM_LABEL : (names[selectedBot.toLowerCase()] ?? `Bot ${selectedBot.slice(0, 4)}`),
          token: pumpToken.trim(),
          buyNote: `poniżej ${usd(PUMP_MIN_POSITION)} pozycji kupi za ${usd(pumpBuyUsd)}`,
          run: publishPump,
        }
      : null;
  const allJobs = [pumpJob, siteJobs.gmgn ?? null, siteJobs.fomo ?? null].filter((j): j is PublishJob => !!j);

  // ----- GMGN i FOMO: osobne konto (okno Chrome → tło) dla każdego portfela, jak pump.fun -----
  const [siteLogins, setSiteLogins] = useState<SiteLogins>({ gmgn: {}, fomo: {} });
  const setSiteLogin = (site: SiteId, address: string, status: SiteLoginStatus) =>
    setSiteLogins((prev) => ({ ...prev, [site]: { ...prev[site], [address]: status } }));

  useEffect(() => {
    if (botAddresses.length === 0) return;
    const inFlight: Record<SiteId, boolean> = { gmgn: false, fomo: false };
    const poll = () => {
      for (const site of SITES) {
        const addrs = byPlatform[site.id];
        if (inFlight[site.id] || addrs.length === 0) continue;
        inFlight[site.id] = true;
        api
          .get<{ address: string; status: SiteLoginStatus }[]>(`/api/callout/${site.id}-login?addrs=${addrs.join(',')}`)
          .then((list) => setSiteLogins((prev) => ({ ...prev, [site.id]: { ...prev[site.id], ...Object.fromEntries(list.map((x) => [x.address, x.status])) } })))
          .catch(() => {})
          .finally(() => { inFlight[site.id] = false; });
      }
    };
    poll();
    const interval = setInterval(poll, 4000);
    return () => clearInterval(interval);
  }, [byPlatform.gmgn.join(','), byPlatform.fomo.join(',')]);

  const loginSite = async (site: SiteDef, address: string) => {
    try {
      const status = await api.post<SiteLoginStatus>(`/api/callout/${site.id}-login`, { address });
      setSiteLogin(site.id, address, status);
      if (status.state === 'logged_in') toast(`Zalogowano na ${site.name}`, 'ok');
      else toast(status.message, 'info', 10000);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  // te same reguły co auto-callouty: które portfele mogą publikować na platformie (Auto-callouty → Platformy)
  const tierOfAddr = useMemo(() => new Map((account?.tradingWallets ?? []).map((w) => [w.address.toLowerCase(), w.tier ?? 'standard'] as const)), [account]);
  const ruleOf = (pl: PlatformId): CalloutTierRule => auto.st?.config.platforms[pl].tiers ?? 'all';
  // wybór portfeli w ręcznym calloucie (Publikacja → Portfele): zwykłe, premium albo wszystkie — razem z regułą platformy
  const [manualTier, setManualTierState] = useState<CalloutTierRule>(() => {
    const v = localStorage.getItem(MANUAL_TIER_KEY);
    return v === 'premium' || v === 'standard' ? v : 'all';
  });
  const setManualTier = (v: CalloutTierRule) => {
    setManualTierState(v);
    localStorage.setItem(MANUAL_TIER_KEY, v);
  };
  // ten sam profil z portfelem Solany i BNB pokazujemy raz — do publikacji portfel zalogowany i z sieci tokena
  const kindOfAddr = useMemo(() => new Map((account?.tradingWallets ?? []).map((w) => [w.address.toLowerCase(), w.kind] as const)), [account]);
  const tokenKind: WalletKind = /0x[0-9a-f]{40}/i.test(manualToken) ? 'evm' : 'solana';
  const profileName = (a: string) => names[a.toLowerCase()] ?? a;
  const profileScore = (pl: PlatformId) => (a: string) => {
    const logged = pl === 'pumpfun' ? botsLogin.some((b) => b.address === a && b.status.state === 'logged_in') : siteLogins[pl as SiteId][a]?.state === 'logged_in';
    return (logged ? 2 : 0) + (kindOfAddr.get(a.toLowerCase()) === tokenKind ? 1 : 0);
  };
  // sieć wybrana w panelu kont (Wszystkie / Solana / BNB) = pula kont ręcznego calloutu
  const [poolChain, setPoolChainState] = useState<ChainTab>(() => {
    const v = localStorage.getItem(POOL_CHAIN_KEY);
    return v === 'solana' || v === 'evm' ? v : 'all';
  });
  const setPoolChain = (c: ChainTab) => {
    setPoolChainState(c);
    localStorage.setItem(POOL_CHAIN_KEY, c);
  };
  const allowedAddr = (pl: PlatformId, addr: string) => {
    const tier = tierOfAddr.get(addr.toLowerCase());
    const chainOk = poolChain === 'all' || kindOfAddr.get(addr.toLowerCase()) === poolChain;
    return chainOk && tierAllowed(ruleOf(pl), tier) && tierAllowed(manualTier, tier);
  };
  // token z innej sieci niż wybrana pula — konta tej puli nie opublikują na nim (bot kupuje w sieci portfela)
  const poolMismatch = poolChain !== 'all' && !!manualToken && poolChain !== tokenKind;
  const ruleNote = (pl: PlatformId): string | null => {
    const cfg = auto.st?.config.platforms;
    if (!cfg) return null;
    const tiers = ruleOf(pl) === 'all' ? null : CALLOUT_TIER_LABEL[ruleOf(pl)];
    const amount = pl === 'gmgn' ? `pozycja pod callout $${cfg.gmgn.buyMinUsd}–${cfg.gmgn.buyMaxUsd}` : null;
    return [tiers, amount].filter(Boolean).join(' · ') || null;
  };
  const pumpProfiles = new Set(onePerProfile(pumpAddresses.filter((a) => allowedAddr('pumpfun', a)), profileName, profileScore('pumpfun')));
  const loggedInBots = botsLogin.filter((b) => b.status.state === 'logged_in' && pumpProfiles.has(b.address));
  const loggedInBotAddrs = loggedInBots.map((b) => b.address);
  // do pętli czekania na portfel z otwartą pozycją (patrz `publishPump`) — zawsze aktualne, w przeciwieństwie do
  // zmiennych złapanych w domknięciu w chwili kliknięcia
  const loggedInBotAddrsRef = useLiveRef(loggedInBotAddrs);
  const unfundedRef = useLiveRef(unfunded);
  useEffect(() => {
    const next = nextAccountChoice(selectedBot, loggedInBotAddrs);
    if (next !== selectedBot) setSelectedBot(next);
  }, [loggedInBotAddrs.join(','), selectedBot]);

  // panel kont: domyślnie zwinięty do paska — callout na całą szerokość; wybór zapamiętany
  const [tplOpen, setTplOpen] = useState(false);
  const [sideOpen, setSideOpen] = useState(() => localStorage.getItem('soldesk.callout.walletsOpen') === '1');
  const toggleSide = () =>
    setSideOpen((o) => {
      localStorage.setItem('soldesk.callout.walletsOpen', o ? '0' : '1');
      return !o;
    });

  return (
    <div className="big-ui">
      <style>{CALLOUT_CSS}</style>
      <PageHeader icon={PageIcons.megaphone} title="Callout" desc="Auto-callouty na serwerze, ręczna publikacja i szablony w zakładkach — konta zawsze po prawej." />

      <div className="co-page no-side">
      <div className="co-main">
      <div className="co-tabs" role="tablist" aria-label="Callout">
        {CALLOUT_TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={`co-tab${tab === id ? ' on' : ''}`} onClick={() => setTab(id)}>
            <b>{label}</b>
            <span className="co-tab-meta">
              {id === 'auto' ? (
                <>
                  <span className={`co-state-dot ${auto.st?.config.enabled ? 'on' : 'off'}`} />
                  {auto.st ? (auto.st.config.enabled ? 'włączone' : 'wyłączone') : '…'}
                </>
              ) : id === 'fomo' ? (
                (auto.st?.config.platforms as { fomo?: { holdMode?: string } } | undefined)?.fomo?.holdMode === 'managed' ? 'trzymanie włączone' : 'trzymanie wyłączone'
              ) : id === 'manual' ? (
                'jeden post teraz'
              ) : (
                `${activeSection?.name ?? '—'} · ${templates.list.length} szablonów`
              )}
            </span>
          </button>
        ))}
      </div>

      <div hidden={tab !== 'auto'}>
        <AutoCalloutTab st={auto.st} setSt={auto.setSt} sections={sections} onOpenTemplates={() => setTab('templates')} />
      </div>

      <div hidden={tab !== 'fomo'}>{tab === 'fomo' && <FomoPositionsPanel />}</div>

      <div hidden={tab !== 'manual'}>
        <div className="co-manual">
          <Panel
            title="Treść"
            actions={
              <button className="btn btn-ghost btn-sm" onClick={() => setDraft('')} disabled={!draft}>
                Wyczyść tekst
              </button>
            }
          >
            <div className="co-sec">
              <div className="co-label">
                <span className="co-step">1</span>Token
              </div>
              <div className="co-token">
                <span className="co-token-ico">{shownToken?.imageUrl ? <img src={shownToken.imageUrl} alt="" /> : (shownToken?.symbol.slice(0, 1).toUpperCase() ?? '?')}</span>
                <div className="co-token-info">
                  <div className="co-ca-row">
                    <input
                      className="mono"
                      value={caInput}
                      onChange={(e) => setCaInput(e.target.value)}
                      placeholder={token ? `${token.symbol} — token sesji · wklej inny CA albo link, żeby go zmienić` : 'Wklej CA albo link (pump.fun, GMGN, FOMO, DexScreener)'}
                      spellCheck={false}
                      aria-label="CA tokena do calloutu"
                    />
                    {caInput && (
                      <button className="btn btn-sm" onClick={() => setCaInput('')}>
                        {token ? 'Token sesji' : 'Wyczyść'}
                      </button>
                    )}
                  </div>
                  {shownToken ? (
                    <div className="co-token-meta">
                      <b>{shownToken.name}</b>
                      <span className="muted">${shownToken.symbol}</span>
                      <span className="badge b-cyan">{chainName(shownToken.chain)}</span>
                      {!caInput.trim() && <Badge tone="green">token sesji</Badge>}
                    </div>
                  ) : caInput.trim() && caInfo?.input === caInput.trim() && caInfo.error ? (
                    <div className="small co-site-warn">{caInfo.error}</div>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="co-sec">
              <div className="co-label">
                <span className="co-step">2</span>Tekst
              </div>
              <div className="co-editor">
                <textarea rows={6} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Wpisz tekst calloutu…" maxLength={2000} aria-label="Tekst calloutu" />
              </div>
              <div className="co-editor-foot">
                <span className="grow" />
                <span className="faint mono">{finalText.length} znaków</span>
              </div>
              <TemplateBar templates={templates} tokenInput={manualToken} draft={finalText} onUse={setDraft} />
            </div>
          </Panel>
          {poolMismatch && (
            <div className="warn-box small">
              Token jest z sieci {tokenKind === 'evm' ? 'BNB/EVM' : 'Solana'}, a w panelu kont wybrana jest sieć {CHAIN_LABEL[poolChain]} — konta tej sieci nie opublikują na tym tokenie. Zmień sieć w panelu po prawej.
            </div>
          )}
          <Panel
            title="Publikacja"
            actions={
              <span className="co-tier-pick">
                <span className={`co-pool-chain${poolMismatch ? ' warn' : ''}`} title="Sieć wybierasz w panelu kont po prawej — z niej jest wybór i losowanie kont">
                  {poolChain === 'all' ? 'Wszystkie sieci' : CHAIN_LABEL[poolChain]}
                </span>
                <span className="small muted">Portfele</span>
                <span className="seg seg-sm" role="radiogroup" aria-label="Z których portfeli publikować">
                  {(['all', 'standard', 'premium'] as const).map((t) => (
                    <button key={t} role="radio" aria-checked={manualTier === t} className={manualTier === t ? 'on' : ''} onClick={() => setManualTier(t)}>
                      {t === 'all' ? 'Wszystkie' : t === 'premium' ? 'Premium' : 'Zwykłe'}
                    </button>
                  ))}
                </span>
              </span>
            }
          >
            <div className="co-sec">
              <div className="co-sites">
              <div className="co-site">
                <div className="co-site-head">
                  <SourceIcon id="pumpfun" size={20} />
                  <b>pump.fun</b>
                  {ruleNote('pumpfun') && <InfoTip>{ruleNote('pumpfun')}</InfoTip>}
                  <span className={`co-site-count${loggedInBots.length ? ' on' : ''}`}>{loggedInBots.length ? `zalogowane: ${loggedInBots.length}` : 'brak zalogowanych kont'}</span>
                </div>
                <div className="co-site-row">
                  <AccountPicker
                    value={selectedBot}
                    onChange={setSelectedBot}
                    ariaLabel="Konto pump.fun do publikacji"
                    title="„Losowe” losuje zalogowane konto z SOL na portfelu. Jeśli nie ma pozycji w tokenie (albo ma mniej niż $1), kupuje ją za „kup za” i publikuje callout."
                    random={
                      loggedInBots.length > 1
                        ? {
                            count: fundedOnly(inSession(loggedInBotAddrs, sessionWallets), unfunded).length,
                            withPosition: withOpenPosition(fundedOnly(inSession(loggedInBotAddrs, sessionWallets), unfunded), openWallets).length,
                          }
                        : null
                    }
                    accounts={loggedInBots.map((b) => ({
                      address: b.address,
                      name: names[b.address.toLowerCase()] ?? shortAddr(b.address),
                      tier: tierOfAddr.get(b.address.toLowerCase()) ?? 'standard',
                      sub: b.status.account ? `${b.status.account} · ${shortAddr(b.address)}` : shortAddr(b.address),
                      notes: b.status.background ? ['w tle'] : [],
                      position: openWallets.has(b.address),
                    }))}
                  />
                  <label
                    className="co-site-buy"
                    title={`Callout na pump.fun może opublikować tylko portfel z co najmniej ${usd(PUMP_MIN_POSITION)} tego tokena. Bez pozycji bot najpierw kupi za tę kwotę (prawdziwe środki). Domyślnie ${usd(PUMP_DEFAULT_BUY)} — z zapasem na opłaty i poślizg.`}
                  >
                    <span>kup za $</span>
                    <input value={pumpBuyInput} onChange={(e) => setPumpBuyInput(e.target.value)} inputMode="decimal" aria-label="Kwota zakupu pozycji na pump.fun w USD" className="mono" />
                  </label>
                  <ActionButton
                    className="co-act"
                    onClick={askPump}
                    disabled={!pumpHasText || !selectedBot || !pumpToken.trim() || !!pumpBuyError}
                    title={`Otwiera stronę tokena na pump.fun; jeśli portfel ma mniej niż ${usd(PUMP_MIN_POSITION)} tego tokena, kupuje za ${usd(pumpBuyUsd)}, potem publikuje callout.`}
                  >
                    Opublikuj
                  </ActionButton>
                </div>
                {pumpBuyError && <div className="err-box small">{pumpBuyError}</div>}
                {confirmingPump && selectedBot && (
                  <ConfirmModal
                    title="Opublikować callout na pump.fun?"
                    confirmLabel={`Opublikuj (zakup do ${usd(pumpBuyUsd)})`}
                    danger
                    onConfirm={insertInPump}
                    onClose={() => setConfirmingPump(false)}
                  >
                    {pumpDraws && <DrawnText templates={templates} tokenInput={pumpToken} text={pumpText} onRedraw={setPumpText} />}
                    <p>
                      Jeśli portfel <b>{selectedBot === RANDOM_ACCOUNT ? `${RANDOM_LABEL} (wylosowane przy publikacji)` : (names[selectedBot.toLowerCase()] ?? `Bot ${selectedBot.slice(0, 4)}`)}</b> ma mniej niż {usd(PUMP_MIN_POSITION)} tego tokena, bot{' '}
                      <b>kupi go za {usd(pumpBuyUsd)}</b> z prawdziwych środków tego portfela (SOL) — tyle samo dla portfeli zwykłych i premium — a potem opublikuje callout. W sesji kupuje bot (z blokadą sprzedaży); bez sesji, w innym tokenie albo z portfela spoza sesji kupuje sama strona pump.fun. Gdy portfel ma już taką pozycję, nic nie kupuje.
                    </p>
                    <p className="muted">Na czas zakupu i publikacji bot nie sprzedaje pozycji z tego portfela.</p>
                  </ConfirmModal>
                )}
              </div>

              {SITES.map((site) => (
                <SitePublish
                  key={site.id}
                  site={site}
                  logins={siteLogins[site.id]}
                  addresses={onePerProfile(byPlatform[site.id].filter((a) => allowedAddr(site.id, a)), profileName, profileScore(site.id))}
                  ruleNote={ruleNote(site.id)}
                  names={names}
                  tierOf={tierOfAddr}
                  text={finalText}
                  templates={templates}
                  tokenInput={manualToken}
                  openWallets={openWallets}
                  sessionWallets={sessionWallets}
                  onLoginRequired={(address, message) => setSiteLogin(site.id, address, { state: 'logged_out', message })}
                  register={registerJob}
                />
              ))}
              </div>

              <PublishAll jobs={allJobs} templates={templates} draft={finalText} />
            </div>
          </Panel>
        </div>
      </div>

      <div hidden={tab !== 'templates'}>
        <div className="co-templates">
          {!tplOpen ? (
            <CalloutSectionCards sections={sections} onOpen={() => setTplOpen(true)} />
          ) : (
            <>
              <CalloutSectionHeader sections={sections} onBack={() => setTplOpen(false)} />
              <Panel title={`Callouty · ${templates.list.length}`}>
                <TemplatesEditor
                  templates={templates}
                  onUse={(text) => {
                    setDraft(text);
                    setTab('manual');
                  }}
                />
              </Panel>
              <Panel title={`Zdjęcia · ${activeSection?.images ?? 0}`}>
                <ImagesEditor section={sections.active} onChanged={refreshSections} />
              </Panel>
            </>
          )}
        </div>
      </div>

      {tab !== 'templates' && (
      <div className="co-below">
        <WalletsPanel
          open={sideOpen}
          onToggle={toggleSide}
          account={account}
          accountError={accountError}
          botsLogin={botsLogin}
          onBotLogin={loginBot}
          siteLogins={siteLogins}
          onSiteLogin={loginSite}
          names={names}
          sources={sources}
          wallet={wallet}
          chainKind={poolChain}
          setChainKind={setPoolChain}
        />
      </div>
      )}
      </div>

      </div>
    </div>
  );
}

/** Konto na liście wyboru w ręcznym calloucie. */
interface PickAccount {
  address: string;
  /** nazwa profilu z zakładki Konta (etykieta portfela) */
  name: string;
  tier: WalletTier;
  /** druga linia: konto na platformie albo skrócony adres */
  sub: string;
  /** dopiski po prawej (np. „w tle”, saldo cash) */
  notes: string[];
  /** portfel ma teraz otwartą pozycję w tokenie sesji */
  position: boolean;
}

/**
 * Wybór konta do ręcznego calloutu: nazwa profilu, poziom (premium), status i wyszukiwarka — zamiast zwykłej listy
 * „Bot xyz”. „Losowe konto” losuje w chwili publikacji (liczby jak dawniej: konta ze środkami / z pozycją).
 */
function AccountPicker(props: {
  value: string | null;
  onChange: (v: string | null) => void;
  accounts: PickAccount[];
  random: { count: number; withPosition: number } | null;
  ariaLabel: string;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  useEffect(() => {
    if (!open) setQ('');
  }, [open]);
  const disabled = props.accounts.length === 0;
  const cur = props.accounts.find((a) => a.address === props.value) ?? null;
  const query = q.trim().toLowerCase();
  const list = query ? props.accounts.filter((a) => a.name.toLowerCase().includes(query) || a.address.toLowerCase().includes(query) || a.sub.toLowerCase().includes(query)) : props.accounts;
  const pick = (v: string | null) => {
    props.onChange(v);
    setOpen(false);
  };
  const avatar = (a: PickAccount) => <span className={`acp-av${a.tier === 'premium' ? ' prem' : ''}`}>{a.name.slice(0, 1).toUpperCase()}</span>;
  const randomRow = (r: { count: number; withPosition: number }) => (
    <>
      <span className="acp-av dice" aria-hidden="true">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3" width="18" height="18" rx="4" />
          <circle cx="8.5" cy="8.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15.5" cy="8.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="8.5" cy="15.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15.5" cy="15.5" r="1.2" fill="currentColor" stroke="none" />
        </svg>
      </span>
      <span className="acp-main">
        <b>Losowe konto</b>
        <span className="acp-sub">
          {r.count} ze środkami · {r.withPosition} z pozycją · losowane przy publikacji
        </span>
      </span>
    </>
  );
  const accountRow = (a: PickAccount) => (
    <>
      {avatar(a)}
      <span className="acp-main">
        <span className="acp-name">
          <b>{a.name}</b>
          {a.tier === 'premium' && <span className="acp-tag">Premium</span>}
          {a.position && <span className="acp-tag pos" title="Ma otwartą pozycję w tokenie sesji">pozycja</span>}
        </span>
        <span className="acp-sub mono">{a.sub}</span>
      </span>
      {a.notes.length > 0 && <span className="acp-notes">{a.notes.join(' · ')}</span>}
    </>
  );
  return (
    <div className={`acp${open ? ' open' : ''}`} ref={ref}>
      <button type="button" className="acp-btn" disabled={disabled} aria-haspopup="listbox" aria-expanded={open} aria-label={props.ariaLabel} title={props.title} onClick={() => setOpen((o) => !o)}>
        {disabled ? (
          <span className="acp-main muted">Brak zalogowanych kont</span>
        ) : props.value === RANDOM_ACCOUNT && props.random ? (
          randomRow(props.random)
        ) : cur ? (
          accountRow(cur)
        ) : (
          <span className="acp-main muted">Wybierz konto…</span>
        )}
        <svg className="acp-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div className="acp-menu" role="listbox" aria-label={props.ariaLabel}>
          {props.accounts.length > 6 && <input className="acp-search" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Szukaj po nazwie albo adresie…" aria-label="Szukaj konta" />}
          <div className="acp-list">
            {props.random && !query && (
              <button type="button" role="option" aria-selected={props.value === RANDOM_ACCOUNT} className={`acp-item${props.value === RANDOM_ACCOUNT ? ' on' : ''}`} onClick={() => pick(RANDOM_ACCOUNT)}>
                {randomRow(props.random)}
              </button>
            )}
            {list.map((a) => (
              <button type="button" role="option" key={a.address} aria-selected={a.address === props.value} className={`acp-item${a.address === props.value ? ' on' : ''}`} onClick={() => pick(a.address)}>
                {accountRow(a)}
              </button>
            ))}
            {list.length === 0 && <div className="acp-empty">Brak kont dla „{q.trim()}”</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- PUBLIKACJA NA GMGN / FOMO ----------

/** Wybór konta (zalogowanego na tej stronie), adres tokena i przycisk publikacji — jedna sekcja na stronę. */
function SitePublish({
  site,
  logins,
  addresses,
  names,
  tierOf,
  text,
  templates,
  tokenInput,
  openWallets,
  sessionWallets,
  onLoginRequired,
  register,
  ruleNote,
}: {
  site: SiteDef;
  logins: Record<string, SiteLoginStatus>;
  addresses: string[];
  names: Record<string, string>;
  /** poziom portfela po adresie (małe litery) — znaczek Premium na liście kont */
  tierOf: Map<string, WalletTier>;
  text: string;
  templates: CalloutTemplatesState;
  /** CA / link z sekcji Token (wspólny dla platform; pusty = token sesji podstawia rodzic) */
  tokenInput: string;
  /** portfele z TERAZ otwartą pozycją w tokenie bieżącej sesji — do wyboru i czekania w „losowym koncie” */
  openWallets: Set<string>;
  sessionWallets: Set<string> | null;
  onLoginRequired: (address: string, message: string) => void;
  /** udostępnia „Opublikuj wszędzie” to, co wybrano w tej sekcji (null = sekcja niegotowa) */
  register: (id: SiteId, job: PublishJob | null) => void;
  /** reguła platformy z Auto-callouty (które portfele, kwota pozycji) — do pokazania przy nazwie */
  ruleNote?: string | null;
}) {
  const [bot, setBot] = useState<string | null>(null);
  const [chain, setChain] = useState<string>(site.evmChains[0]!.value);
  const isEvm = /^\s*0x/i.test(tokenInput) || /0x[0-9a-f]{40}/i.test(tokenInput);
  // link do tokena na tej stronie już mówi, która to sieć (np. fomo.family/tokens/bnb/0x…) — wtedy bez wyboru
  const linkChain = tokenInput.match(site.linkChain)?.[1]?.toLowerCase() ?? null;
  const evmChain = linkChain ?? chain;
  const evmChainLabel = site.evmChains.find((c) => c.value === evmChain)?.label ?? evmChain;

  const loggedIn = addresses.filter((a) => logins[a]?.state === 'logged_in');
  const unfunded = useUnfunded();
  // do losowania konta w chwili publikacji (patrz `send`) — zawsze aktualne
  const loggedInRef = useLiveRef(loggedIn);
  const sessionWalletsRef = useLiveRef(sessionWallets);
  const unfundedRef = useLiveRef(unfunded);
  useEffect(() => {
    const next = nextAccountChoice(bot, loggedIn);
    if (next !== bot) setBot(next);
  }, [loggedIn.join(','), bot]);
  const isRandom = bot === RANDOM_ACCOUNT;

  // fomo: kwota pozycji (Thesis wymaga posiadania tokena) i saldo wybranego konta
  const [buyInput, setBuyInput] = useState(() => String(site.buy?.def ?? ''));
  const buyUsd = Number(buyInput.replace(',', '.'));
  const buyError = !site.buy
    ? null
    : !Number.isFinite(buyUsd) || buyUsd < site.buy.min
      ? `Minimum ${usd(site.buy.min)} — mniejszej thesis fomo nie pokazuje w feedzie tokena`
      : buyUsd > site.buy.max
        ? `Maksymalnie ${usd(site.buy.max)} na jeden zakup`
        : null;
  const bnbUsdOf = useBnbUsdOf(names);
  const cash = bot && !isRandom ? (logins[bot]?.cashUsd ?? null) : null;
  const bnbUsd = bot && !isRandom ? bnbUsdOf(bot) : null;
  // dostępne do zakupu: cash + BNB z portfela konta (minus ok. $1 na gaz i most)
  const available = cash === null && bnbUsd === null ? null : (cash ?? 0) + Math.max(0, (bnbUsd ?? 0) - 1);
  const lowCash = !!site.buy && available !== null && !buyError && available < buyUsd;
  const [confirming, setConfirming] = useState(false);
  const nameOf = (a: string) => names[a.toLowerCase()] ?? `Bot ${a.slice(0, 4)}`;
  const botName = isRandom ? RANDOM_LABEL : bot ? nameOf(bot) : '';

  // tekst do wysłania: z pola albo wylosowany z szablonów
  const [outgoing, setOutgoing] = useState('');
  // losujemy z szablonów, gdy włączone „Losuj przed każdym postem” ALBO pole tekstu jest puste (wtedy „Losuj” wciska się sam)
  const draws = templates.random || (!text && templates.usable(tokenInput).length > 0);
  const hasText = draws ? templates.usable(tokenInput).length > 0 : !!text;
  const start = () => {
    const next = draws ? templates.draw(tokenInput) : text;
    if (!next) return;
    setOutgoing(next);
    // zakup za prawdziwe środki albo tekst z losowania — zawsze najpierw potwierdzenie
    if (site.buy || draws) setConfirming(true);
    else return publish(next);
  };

  /** Publikacja z wybranego konta — zwraca wynik (używane przez przycisk sekcji i „Opublikuj wszędzie”). */
  const send = async (message: string): Promise<CalloutResult> => {
    // „Losowe konto”: dowolne zalogowane z saldem — serwer sam otworzy pozycję pod callout (patrz `pickRandomAccount`)
    // FOMO płaci za pozycję w USDC z konta — SOL na portfelu (często 0) nie wyklucza konta z losowania
    const addr = isRandom ? pickRandomAccount(loggedInRef.current, site.id === 'fomo' ? undefined : unfundedRef.current, sessionWalletsRef.current) : bot;
    if (!addr) {
      return {
        status: 'partial',
        message: isRandom ? `Żadne zalogowane konto ${site.name} z portfeli tej sesji (zwykłe/premium) nie ma środków.` : `Nie wybrano konta ${site.name}.`,
      };
    }
    await navigator.clipboard.writeText(message).catch(() => undefined);
    const r = await api.post<CalloutResult>(`/api/callout/${site.id}`, {
      address: addr,
      token: tokenInput,
      // sieć tylko dla adresu 0x — adres Solany serwer rozpoznaje sam
      ...(isEvm ? { chain: evmChain } : {}),
      ...(site.buy ? { buyUsd } : {}),
      text: message,
    });
    if (r.status === 'login_required') onLoginRequired(addr, r.message);
    return isRandom ? { ...r, message: `${nameOf(addr)}: ${r.message}` } : r;
  };

  const publish = async (message: string) => {
    const r = await send(message);
    toast(r.message, resultTone(r.status), 12000);
  };

  // sekcja gotowa (konto, token, poprawna kwota) → zgłaszamy ją do „Opublikuj wszędzie”
  const ready = !!bot && !!tokenInput.trim() && !buyError;
  useEffect(() => {
    register(
      site.id,
      ready
        ? {
            platform: site.name,
            account: botName,
            token: tokenInput.trim(),
            buyNote: site.buy ? `bez pozycji kupi za ${usd(buyUsd)}` : null,
            run: send,
          }
        : null,
    );
  }, [ready, bot, tokenInput, evmChain, isEvm, buyUsd, botName, loggedIn.join(',')]);
  useEffect(() => () => register(site.id, null), []);

  return (
    <div className="co-site">
      <div className="co-site-head">
        <SourceIcon id={site.id} size={20} />
        <b>{site.name}</b>
        {(ruleNote || (isEvm && linkChain)) && (
          <InfoTip>
            {ruleNote}
            {isEvm && linkChain && <div>Sieć z linku: {evmChainLabel}</div>}
          </InfoTip>
        )}
        <span className={`co-site-count${loggedIn.length ? ' on' : ''}`}>{loggedIn.length ? `zalogowane: ${loggedIn.length}` : 'brak zalogowanych kont'}</span>
      </div>
      <div className="co-site-row">
        <AccountPicker
          value={bot}
          onChange={setBot}
          ariaLabel={`Konto ${site.name} do publikacji`}
          title="„Losowe” losuje zalogowane konto ze środkami. Jeśli nie ma pozycji w tokenie, w sesji kupuje ją bot (FOMO: albo samo za USDC) i publikuje callout."
          random={
            loggedIn.length > 1
              ? {
                  count: fundedOnly(inSession(loggedIn, sessionWallets), site.id === 'fomo' ? undefined : unfunded).length,
                  withPosition: withOpenPosition(inSession(loggedIn, sessionWallets), openWallets).length,
                }
              : null
          }
          accounts={loggedIn.map((a) => {
            const c = logins[a]?.cashUsd;
            const b = site.buy ? bnbUsdOf(a) : null;
            const notes = [...(logins[a]?.background ? ['w tle'] : []), ...(site.buy && typeof c === 'number' ? [`${usd(c)} cash`] : []), ...(b !== null ? [`${usd(b)} BNB`] : [])];
            return { address: a, name: names[a.toLowerCase()] ?? shortAddr(a), tier: tierOf.get(a.toLowerCase()) ?? 'standard', sub: shortAddr(a), notes, position: openWallets.has(a) };
          })}
        />
        {isEvm && !linkChain && (
          <select className="co-site-net" value={chain} onChange={(e) => setChain(e.target.value)} aria-label={`Sieć tokena na ${site.name}`}>
            {site.evmChains.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        )}
        {site.buy ? (
          <label className="co-site-buy" title={`Thesis na ${site.name} da się napisać tylko mając token — bez pozycji bot najpierw kupi za tę kwotę (prawdziwe środki). Minimum ${usd(site.buy.min)}.`}>
            <span>kup za $</span>
            <input value={buyInput} onChange={(e) => setBuyInput(e.target.value)} inputMode="decimal" aria-label={`Kwota zakupu pozycji na ${site.name} w USD`} className="mono" />
          </label>
        ) : null}
        <ActionButton
          className="co-act"
          onClick={start}
          disabled={!hasText || !tokenInput.trim() || !bot || !!buyError}
          title={
            site.buy
              ? `Otwiera stronę tokena na ${site.name}; jeśli konto nie ma pozycji, kupuje ją za ${usd(buyUsd)}, potem publikuje Thesis.`
              : `Otwiera stronę tokena na ${site.name} w przeglądarce wybranego konta, wpisuje tekst i wysyła.`
          }
        >
          Opublikuj
        </ActionButton>
      </div>
      {buyError && <div className="err-box small">{buyError}</div>}
      {lowCash && (
        <div className="small co-site-warn">
          Na tym koncie jest {usd(cash ?? 0)} cash{bnbUsd !== null ? ` + ${usd(bnbUsd)} BNB` : ''} — za mało na pozycję {usd(buyUsd)}, chyba że konto już ma ten token. Doślij BNB na portfel konta albo wpłać w fomo („Deposit more”).
        </div>
      )}
      {confirming && (
        <ConfirmModal
          title={`Opublikować ${site.buy ? 'Thesis' : 'callout'} na ${site.name}?`}
          confirmLabel={site.buy ? `Opublikuj (zakup do ${usd(buyUsd)})` : 'Opublikuj'}
          danger={!!site.buy}
          onConfirm={() => publish(outgoing)}
          onClose={() => setConfirming(false)}
        >
          {draws && <DrawnText templates={templates} tokenInput={tokenInput} text={outgoing} onRedraw={setOutgoing} />}
          {site.buy ? (
            <>
              <p>
                Jeśli konto <b>{isRandom ? `${RANDOM_LABEL} (wylosowane przy publikacji)` : botName}</b> nie ma jeszcze pozycji w tym tokenie, bot <b>kupi go na fomo za {usd(buyUsd)}</b> z prawdziwych środków tego konta, a potem
                opublikuje Thesis. Gdy konto ma już pozycję, nic nie kupuje.
              </p>
              {(cash !== null || bnbUsd !== null) && <p className="small muted">Saldo konta: {usd(cash ?? 0)} cash na fomo{bnbUsd !== null ? ` + ${usd(bnbUsd)} BNB na portfelu (bot dośle z niego USDC)` : ''}.</p>}
              <p className="small muted">Zakupu bot nie powtarza: jeśli po kliknięciu „Buy” pozycja się nie pokaże, otworzy okno konta, żebyś sprawdził to sam.</p>
            </>
          ) : (
            <p>
              Tekst zostanie opublikowany z konta <b>{isRandom ? `${RANDOM_LABEL} (wylosowane przy publikacji)` : botName}</b>.
            </p>
          )}
        </ConfirmModal>
      )}
    </div>
  );
}

// ---------- OPUBLIKUJ WSZĘDZIE ----------

type PlanItem = { job: PublishJob; text: string; result: CalloutResult | null; running: boolean; waitUntil?: number | null };
/** „Opublikuj wszędzie”: przed każdą publikacją losowe opóźnienie w tym zakresie (ms). */
const PUBLISH_DELAY_MIN_MS = 5_000;
const PUBLISH_DELAY_MAX_MS = 15_000;

/**
 * Jedno kliknięcie dla wszystkich gotowych sekcji (konto + token wybrane w sekcji): dla każdej platformy losuje osobny
 * tekst z szablonów (gdy szablonów brak — tekst z pola), pokazuje listę do potwierdzenia, a potem publikuje po kolei.
 */
function PublishAll({ jobs, templates, draft }: { jobs: PublishJob[]; templates: CalloutTemplatesState; draft: string }) {
  const [plan, setPlan] = useState<PlanItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const textFor = (job: PublishJob) => (templates.usable(job.token).length > 0 ? templates.draw(job.token) : draft) || '';
  const canStart = jobs.length > 0 && jobs.every((j) => templates.usable(j.token).length > 0 || !!draft);
  const done = !!plan && plan.every((p) => p.result);

  const buildPlan = (): PlanItem[] => jobs.map((job) => ({ job, text: textFor(job), result: null, running: false }));
  const open = () => setPlan(buildPlan());

  // publikuje po kolei listę zadań; onUpdate (gdy podane) pokazuje postęp w oknie — bez niego działa po cichu w tle
  const runPlan = async (items: PlanItem[], onUpdate?: (items: PlanItem[]) => void, toastKind: 'ok' | 'info' = 'ok') => {
    setBusy(true);
    const results: CalloutResult[] = [];
    // po kolei — każda platforma ma własną przeglądarkę konta, ale publikujemy jedną po drugiej
    for (let i = 0; i < items.length; i++) {
      // losowe opóźnienie 0–15 s przed każdą publikacją; w oknie widać odliczanie
      const waitUntil = Date.now() + PUBLISH_DELAY_MIN_MS + Math.random() * (PUBLISH_DELAY_MAX_MS - PUBLISH_DELAY_MIN_MS);
      items = items.map((it, k) => (k === i ? { ...it, waitUntil } : it));
      onUpdate?.(items);
      while (Date.now() < waitUntil) await new Promise((res) => setTimeout(res, Math.min(250, waitUntil - Date.now())));
      items = items.map((it, k) => (k === i ? { ...it, waitUntil: null, running: true } : it));
      onUpdate?.(items);
      let r: CalloutResult;
      try {
        r = await items[i]!.job.run(items[i]!.text);
      } catch (e) {
        r = { status: 'partial', message: (e as Error).message };
      }
      results.push(r);
      items = items.map((it, k) => (k === i ? { ...it, running: false, result: r } : it));
      onUpdate?.(items);
    }
    setBusy(false);
    const ok = results.filter((r) => r.status === 'ready').length;
    const platforms = items.map((it) => it.job.platform).join(', ');
    toast(`Opublikowano callout (${ok}/${results.length}): ${platforms}`, ok === results.length ? toastKind : 'warn', 9000);
    return results;
  };

  const redraw = (i: number) => setPlan((p) => p && p.map((it, k) => (k === i ? { ...it, text: textFor(it.job) } : it)));

  // okno „Opublikuj wszędzie” publikuje samo, od razu po pojawieniu się — bez czekania na klik
  useEffect(() => {
    if (plan && !busy && plan.every((p) => !p.result)) runPlan(plan, (items) => setPlan(items));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan]);

  return (
    <div className="co-publish-all">
      <ActionButton
        className="btn-primary co-act"
        onClick={open}
        disabled={!canStart}
        title="Dla każdej sekcji z wybranym kontem i tokenem losuje osobny tekst z szablonów i publikuje po kolei — po potwierdzeniu."
      >
        <span className="co-act-title">Opublikuj wszędzie{jobs.length ? ` (${jobs.length})` : ''}</span>
        <span className="co-act-sub">
          {jobs.length === 0
            ? 'Wybierz konto i token w sekcjach powyżej'
            : `${jobs.map((j) => j.platform).join(' → ')} · osobny losowy tekst dla każdej platformy`}
        </span>
      </ActionButton>
      {plan && (
        <Modal
          title="Opublikować wszędzie?"
          onClose={() => !busy && setPlan(null)}
          footer={
            <>
              <button className="btn" disabled={busy} onClick={() => setPlan(null)}>
                {done ? 'Zamknij' : 'Anuluj'}
              </button>
              {!done && (
                <ActionButton
                  className="btn-red"
                  disabled={busy || plan.some((p) => !p.text)}
                  onClick={() => runPlan(plan, (items) => setPlan(items))}
                >
                  Opublikuj {plan.length}
                </ActionButton>
              )}
            </>
          }
        >
          <div className="co-pa-list">
            {plan.map((it, i) => (
              <div key={it.job.platform} className="co-pa-item">
                <div className="co-pa-head">
                  <b>{it.job.platform}</b>
                  <span className="small muted">
                    {it.job.account} · <span className="mono">{it.job.token.length > 20 ? `${it.job.token.slice(0, 8)}…${it.job.token.slice(-6)}` : it.job.token}</span>
                  </span>
                </div>
                <div className="co-tpl-body">{it.text || <span className="faint">brak tekstu</span>}</div>
                <div className="co-pa-foot">
                  {it.job.buyNote && <span className="small muted">{it.job.buyNote}</span>}
                  <span className="grow" />
                  {!it.result && !it.running && (
                    <button className="btn btn-sm" disabled={busy || templates.usable(it.job.token).length < 2} onClick={() => redraw(i)}>
                      Losuj ponownie
                    </button>
                  )}
                  {it.waitUntil && <WaitCountdown until={it.waitUntil} />}
                  {it.running && <span className="small muted">publikuję…</span>}
                </div>
                {it.result && <div className={`small ${it.result.status === 'ready' ? 'co-pa-ok' : 'co-site-warn'}`}>{it.result.message}</div>}
              </div>
            ))}
          </div>
          {!done && <p className="muted">Po kolei z kont wybranych w sekcjach. Konto bez pozycji najpierw kupi token za podaną kwotę.</p>}
        </Modal>
      )}
    </div>
  );
}

type AutoPlatformId = 'pumpfun' | 'gmgn' | 'fomo';
interface AutoCalloutStatus {
  config: {
    enabled: boolean;
    perMinute: number;
    maxParallel: number;
    token: { address: string; chain: string; symbol: string; name: string } | null;
    platforms: {
      pumpfun: { enabled: boolean; tiers: CalloutTierRule; buyUsd: number };
      gmgn: { enabled: boolean; tiers: CalloutTierRule; buyMinUsd: number; buyMaxUsd: number };
      fomo: { enabled: boolean; tiers: CalloutTierRule; buyMinUsd: number; buyMaxUsd: number; sellOnPage?: boolean; holdMode?: 'sell' | 'timed' | 'hold'; holdSeconds?: number };
    };
  };
  platformInfo?: Record<AutoPlatformId, { wallets: number; reason: string | null }>;
  sessionRunning: boolean;
  target: { source: 'session' | 'ca'; address: string; chain: string; symbol: string | null } | null;
  nextAt: number | null;
  running: boolean;
  current: string | null;
  history: { at: number; platform: string; account: string | null; status: string; message: string }[];
  /** hamulec spadku ceny (starszy serwer go nie wysyła) */
  dropGuard?: { enabled: boolean; paused: boolean; text: string; dropFromPeakPct: number | null; pausedSince: number | null };
}
const AUTO_PLATFORM_LABEL: Record<AutoPlatformId, string> = { pumpfun: 'pump.fun', gmgn: 'GMGN', fomo: 'FOMO' };

/** Stan auto-publikacji z serwera (co 5 s) — używa go zakładka i jej etykieta. */
// ostatni stan zostaje w pamięci i w localStorage — po zmianie zakładki albo odświeżeniu strony dziennik widać od razu
const AUTO_STATUS_CACHE = 'soldesk.callout.autoStatus';
let autoStatusCache: AutoCalloutStatus | null = (() => {
  try {
    return JSON.parse(localStorage.getItem(AUTO_STATUS_CACHE) ?? 'null') as AutoCalloutStatus | null;
  } catch {
    return null;
  }
})();
function useAutoStatus() {
  const [st, setStState] = useState<AutoCalloutStatus | null>(autoStatusCache);
  const setSt = (r: AutoCalloutStatus) => {
    autoStatusCache = r;
    try {
      localStorage.setItem(AUTO_STATUS_CACHE, JSON.stringify(r));
    } catch {
      // pełny localStorage — zostaje kopia w pamięci
    }
    setStState(r);
  };
  useEffect(() => {
    let alive = true;
    const load = () => api.get<AutoCalloutStatus>('/api/callout/auto').then((r) => alive && setSt(r)).catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return { st, setSt };
}

/** Jak platforma pokazuje callouty — próg, od którego callout jest widoczny (źródła w shared/calloutPlatforms.ts). */
const PLATFORM_VISIBILITY: Record<AutoPlatformId, string> = {
  pumpfun: 'widoczne wszystkie · wymaga min. $1 pozycji',
  gmgn: 'wymaga posiadania tokena — próg zależy od tokena (np. $8) · bez sesji bot kupuje pozycję sam (BNB z portfela konta)',
  fomo: `thesis widać od ok. $${FOMO_MIN_VISIBLE_USD} pozycji (najniższy filtr widza, domyślny ~$1000)`,
};

/** Ile ostatnich wpisów dziennika widać, zanim się go rozwinie. */
const LOG_PREVIEW = 6;

/** Etykieta platformy z dziennika („pump.fun”, „GMGN”, „FOMO”) → id do ikony. */
const AUTO_LABEL_TO_ID: Record<string, AutoPlatformId> = { 'pump.fun': 'pumpfun', GMGN: 'gmgn', FOMO: 'fomo' };

/**
 * Zakładka „Auto-callouty”: publikacja działa na SERWERZE (24/7, także bez otwartego panelu). Po lewej ustawienia
 * (włącznik, token, platformy, tempo, sekcja szablonów), po prawej dziennik wyników.
 */
function AutoCalloutTab({ st, setSt, sections, onOpenTemplates }: { st: AutoCalloutStatus | null; setSt: (s: AutoCalloutStatus) => void; sections: CalloutSectionsState; onOpenTemplates: () => void }) {
  const [ca, setCa] = useState('');
  const [logOpen, setLogOpen] = useState(false);
  const now = useNow(5_000);
  if (!st) return <Panel title="Auto-callouty"><div className="muted">Wczytuję…</div></Panel>;
  const c = st.config;
  const save = async (patch: unknown) => {
    try {
      setSt(await api.put<AutoCalloutStatus>('/api/callout/auto', patch));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  /** liczba z pola — zapis po wyjściu z pola, tylko w zakresie (serwer i tak pilnuje) */
  const saveNum = (raw: string, min: number, max: number, current: number, patch: (v: number) => unknown) => {
    const v = Number(raw.replace(',', '.'));
    if (Number.isFinite(v) && v >= min && v <= max && v !== current) void save(patch(v));
  };
  const nextIn = st.nextAt ? Math.max(0, Math.round((st.nextAt - now) / 1000)) : null;
  // hamulec spadku wstrzymuje tylko pump.fun i GMGN — FOMO publikuje dalej
  const braked = ''; // hamulec spadku wyłączony (11.12)
  const state = !c.enabled
    ? { tone: 'off', text: 'Wyłączone' }
    : !st.target
      ? { tone: 'wait', text: 'Czeka na sesję albo token (CA)' }
      : st.running
        ? { tone: 'on', text: `Publikuję${st.current ? ` · ${st.current}` : ''}${nextIn !== null ? ` · następna za ${nextIn} s` : ''}${braked}` }
        : nextIn !== null
          ? { tone: 'on', text: `Działa · następna za ${nextIn} s${braked}` }
          : braked
            ? { tone: 'wait', text: 'pump.fun i GMGN wstrzymane — spadek ceny' }
            : { tone: 'on', text: 'Działa · planuję…' };
  const active = sections.sections.find((x) => x.id === sections.active);
  const ok = st.history.filter((h) => h.status === 'ready').length;
  return (
    <div className="co-auto">
      <Panel
        title="Auto-callouty"
        actions={
          <>
            <span className={`co-state ${state.tone}`}><span className="co-state-dot" />{state.text}</span>
            {c.enabled && (
              <ActionButton className="btn-sm btn-red" success="Sesja calloutów zakończona" onClick={() => save({ enabled: false })}>
                Zakończ sesję calloutów
              </ActionButton>
            )}
          </>
        }
      >
        <div className="co-auto-switch">
          <Toggle checked={c.enabled} onChange={(v) => save({ enabled: v })} label={c.enabled ? 'Włączone na serwerze' : 'Wyłączone'} />
          <InfoTip>Działa na serwerze 24/7 — także przy zamkniętym panelu. Losuje zalogowane konto i wylosowany szablon.</InfoTip>
        </div>

        <div className="co-field">
          <div className="co-field-label">
            Token
            <InfoTip>Działająca sesja ma pierwszeństwo. Bez sesji bot sam nic nie kupuje — pozycję kupuje strona (pump.fun, FOMO) za kwotę „kup za”.</InfoTip>
          </div>
          <div className="co-field-body">
            {st.target?.source === 'session' ? (
              <div className="co-target">
                <Badge tone="green" dot>Sesja</Badge>
                <b>{st.target.symbol ? `$${st.target.symbol}` : shortAddr(st.target.address)}</b>
                <InfoTip>Callouty idą na token bieżącej sesji.{c.token ? ` CA $${c.token.symbol || '?'} zadziała po jej zakończeniu.` : ''}</InfoTip>
              </div>
            ) : c.token ? (
              <div className="co-target">
                <Badge tone="blue">CA</Badge>
                <b>${c.token.symbol || '?'}</b>
                <span className="mono small muted" title={c.token.address}>
                  {shortAddr(c.token.address)} · {chainName(c.token.chain)}
                </span>
                <ActionButton className="btn-sm" onClick={async () => setSt(await api.del<AutoCalloutStatus>('/api/callout/auto/token'))}>
                  Usuń
                </ActionButton>
              </div>
            ) : (
              <div className="muted">Brak sesji i CA — wklej CA poniżej.</div>
            )}
            <div className="co-ca-row">
              <input value={ca} onChange={(e) => setCa(e.target.value)} placeholder="Wklej CA albo link (pump.fun, GMGN, DexScreener)" aria-label="CA tokena do calloutów bez sesji" spellCheck={false} />
              <ActionButton
                className="btn-primary"
                disabled={!ca.trim()}
                success="Ustawiono token do calloutów"
                onClick={async () => {
                  setSt(await api.put<AutoCalloutStatus>('/api/callout/auto/token', { input: ca }));
                  setCa('');
                }}
              >
                Ustaw CA
              </ActionButton>
            </div>
          </div>
        </div>

        <div className="co-field">
          <div className="co-field-label">Platformy</div>
          <div className="co-field-body co-auto-plats">
            {(Object.keys(AUTO_PLATFORM_LABEL) as AutoPlatformId[]).map((p) => {
              const cfg = c.platforms[p];
              const info = st.platformInfo?.[p];
              const range = p === 'pumpfun' ? null : (cfg as { buyMinUsd: number; buyMaxUsd: number });
              const floor = p === 'fomo' ? FOMO_MIN_VISIBLE_USD : GMGN_MIN_HOLD_USD;
              return (
                <div key={p} className={`co-auto-plat${cfg.enabled ? ' on' : ''}`}>
                  <label className="co-auto-plat-head">
                    <input type="checkbox" checked={cfg.enabled} onChange={(e) => save({ platforms: { [p]: { enabled: e.target.checked } } })} />
                    <SourceIcon id={p} size={22} />
                    <b>{AUTO_PLATFORM_LABEL[p]}</b>
                    <InfoTip>{PLATFORM_VISIBILITY[p]}</InfoTip>
                  </label>
                  <div className="seg seg-sm co-auto-tiers" role="radiogroup" aria-label={`Które portfele publikują na ${AUTO_PLATFORM_LABEL[p]}`}>
                    {CALLOUT_TIER_RULES.map((t) => (
                      <button key={t} role="radio" aria-checked={cfg.tiers === t} className={cfg.tiers === t ? 'on' : ''} onClick={() => cfg.tiers !== t && save({ platforms: { [p]: { tiers: t } } })}>
                        {t === 'all' ? 'Wszystkie' : t === 'premium' ? 'Premium' : 'Zwykłe'}
                      </button>
                    ))}
                  </div>
                  {range === null ? (
                    <label className="co-site-buy" title="Bez pozycji w tokenie pump.fun nie pozwoli opublikować — wtedy konto najpierw kupi za tę kwotę (prawdziwe środki).">
                      <span>kup za $</span>
                      <input
                        key={`pump-${c.platforms.pumpfun.buyUsd}`}
                        defaultValue={c.platforms.pumpfun.buyUsd}
                        inputMode="decimal"
                        className="mono"
                        aria-label="Kwota zakupu pod callout na pump.fun"
                        onBlur={(e) => saveNum(e.target.value, 1, 100, c.platforms.pumpfun.buyUsd, (v) => ({ platforms: { pumpfun: { buyUsd: v } } }))}
                      />
                    </label>
                  ) : (
                    <label className="co-site-buy co-auto-range" title={`Pozycja pod callout: losowo z tego zakresu (prawdziwe środki). Minimum ${usd(floor)}.`}>
                      <span>kup za $</span>
                      <input
                        key={`${p}-min-${range.buyMinUsd}`}
                        defaultValue={range.buyMinUsd}
                        inputMode="decimal"
                        className="mono"
                        aria-label={`Minimalna kwota zakupu pod callout na ${AUTO_PLATFORM_LABEL[p]}`}
                        onBlur={(e) => saveNum(e.target.value, floor, 100, range.buyMinUsd, (v) => ({ platforms: { [p]: { buyMinUsd: v, buyMaxUsd: Math.max(v, range.buyMaxUsd) } } }))}
                      />
                      <span>–</span>
                      <input
                        key={`${p}-max-${range.buyMaxUsd}`}
                        defaultValue={range.buyMaxUsd}
                        inputMode="decimal"
                        className="mono"
                        aria-label={`Maksymalna kwota zakupu pod callout na ${AUTO_PLATFORM_LABEL[p]}`}
                        onBlur={(e) => saveNum(e.target.value, range.buyMinUsd, 100, range.buyMaxUsd, (v) => ({ platforms: { [p]: { buyMaxUsd: v } } }))}
                      />
                    </label>
                  )}

                  {p === 'fomo' && <span className="small muted">pozycja po calloucie: Ustawienia → Callouty</span>}
                  {info?.reason ? <span className="small co-auto-warn">{info.reason}</span> : st.target && info ? <span className="small muted">{info.wallets} kont może publikować</span> : null}
                </div>
              );
            })}
          </div>
        </div>

        <div className="co-field">
          <div className="co-field-label">Tempo</div>
          <div className="co-field-body co-inline">
            <input
              key={`rate-${c.perMinute}`}
              type="number"
              min={0.1}
              max={6}
              step={0.1}
              defaultValue={c.perMinute}
              aria-label="Callouty na minutę na platformę"
              className="mono co-rate"
              onBlur={(e) => saveNum(e.target.value, 0.1, 6, c.perMinute, (v) => ({ perMinute: v }))}
            />
            <span>na minutę na każdej platformie</span>
            <InfoTip>Odstęp losowo ±35%, do {c.maxParallel} publikacji naraz, każda z innego konta.</InfoTip>
          </div>
        </div>

        <div className="co-field">
          <div className="co-field-label">Szablony</div>
          <div className="co-field-body co-inline">
            <b>{active?.name ?? '—'}</b>
            <span className="small muted">
              {active ? `${active.templates} szablonów · ${active.images} zdjęć` : ''}
            </span>
            <button className="btn btn-sm" onClick={onOpenTemplates}>
              Zmień szablon / edytuj →
            </button>
          </div>
        </div>
      </Panel>

      <Panel title="Dziennik" actions={st.history.length ? <span className="small muted">udane {ok} z {st.history.length}</span> : undefined} flush>
        {st.history.length === 0 ? (
          <div className="empty">Jeszcze nic nie opublikowano.</div>
        ) : (
          <div className={`co-log${logOpen ? ' open' : ''}${st.history.length > LOG_PREVIEW ? ' more' : ''}`}>
            {(logOpen ? st.history : st.history.slice(0, LOG_PREVIEW)).map((h, i) => (
              <div key={i} className={`co-log-row ${h.status === 'ready' ? 'ok' : 'warn'}`}>
                <span className="mono small faint">{new Date(h.at).toLocaleTimeString()}</span>
                {AUTO_LABEL_TO_ID[h.platform] ? <SourceIcon id={AUTO_LABEL_TO_ID[h.platform]} size={18} /> : <span />}
                <span className="co-log-acc">{h.account ?? '—'}</span>
                <span className="co-log-msg">{h.message}</span>
              </div>
            ))}
          </div>
        )}
        {st.history.length > LOG_PREVIEW && (
          <button className="co-log-toggle" onClick={() => setLogOpen((v) => !v)} aria-expanded={logOpen}>
            <span className={`co-log-arrow${logOpen ? ' up' : ''}`} aria-hidden="true">
              ▾
            </span>
            {logOpen ? 'Zwiń' : `Pokaż wszystkie (${st.history.length})`}
          </button>
        )}
      </Panel>
    </div>
  );
}

/** Odliczanie do publikacji danej platformy (losowe opóźnienie w „Opublikuj wszędzie”). */
function WaitCountdown({ until }: { until: number }) {
  const now = useNow(250);
  return <span className="small muted">publikacja za {Math.max(0, Math.ceil((until - now) / 1000))} s…</span>;
}

// ---------- WALLETS PANEL ----------

/** Profil w panelu kont: portfele tej samej platformy, nazwy i poziomu (np. FOMO: Solana + BNB). Pola jak pierwszego portfela. */
type ProfileRow = WalletRow & { wallets: WalletRow[] };

interface WalletRow {
  key: string;
  name: string;
  role: 'trading' | 'trading-off';
  address: string;
  kind: WalletKind;
  /** sieć do linku w eksploratorze (np. 'solana' albo klucz sieci EVM jak 'bsc') */
  chain: string;
  nativeSymbol: string;
  balance: number | null;
  /** saldo w dolarach (null = brak salda albo kursu) */
  usd: number | null;
  tier: WalletTier;
}

const usdOf = (balance: number | null, price: number): number | null => (balance !== null && price > 0 ? balance * price : null);

/** Saldo kont w panelu: w dolarach (domyślnie) albo w walucie sieci (SOL / BNB). */
type BalanceUnit = 'usd' | 'native';
const BALANCE_UNIT_KEY = 'soldesk.callout.balanceUnit';

const TIER_KEY = 'soldesk.callout.walletTier';
const TIER_LABEL: Record<WalletTier, string> = { standard: 'Zwykłe', premium: 'Premium' };
const TIER_TABS: WalletTier[] = ['standard', 'premium'];
function loadTier(): WalletTier {
  return localStorage.getItem(TIER_KEY) === 'premium' ? 'premium' : 'standard';
}

const ROLE_ORDER: WalletRow['role'][] = ['trading', 'trading-off'];

type ChainTab = 'all' | WalletKind;
const CHAIN_LABEL: Record<ChainTab, string> = { all: 'Wszystkie sieci', solana: 'Solana', evm: 'BNB' };
const CHAIN_TABS: ChainTab[] = ['all', 'solana', 'evm'];

type LoginTab = 'all' | 'in' | 'out';
const TAB_LABEL: Record<LoginTab, string> = { all: 'Wszystkie', in: 'Zalogowane', out: 'Czekają na logowanie' };
const TABS: LoginTab[] = ['in', 'out', 'all'];

function WalletsPanel({
  account,
  accountError,
  botsLogin,
  onBotLogin,
  siteLogins,
  onSiteLogin,
  names,
  sources,
  wallet,
  chainKind,
  setChainKind,
  open,
  onToggle,
}: {
  /** panel rozwinięty (domyślnie zwinięty do pionowego paska po prawej) */
  open: boolean;
  onToggle: () => void;
  /** sieć wybrana w panelu — ta sama pula kont dla ręcznego calloutu (wybór i „Losowe konto”) */
  chainKind: ChainTab;
  setChainKind: (c: ChainTab) => void;
  account: AccountInfo | null;
  accountError: string | null;
  botsLogin: { address: string; status: PumpLoginStatus; lastChecked: number | null }[];
  onBotLogin: (address: string) => void;
  siteLogins: SiteLogins;
  onSiteLogin: (site: SiteDef, address: string) => Promise<void>;
  names: Record<string, string>;
  sources: Record<string, string>;
  wallet: any;
}) {
  const loginMap = new Map(botsLogin.map((b) => [b.address, b]));
  // „zalogowany” = zalogowany na SWOJEJ platformie (każdy portfel ma jedną)
  const isLogged = (addr: string): boolean => {
    const p = platformOf(sources, addr);
    if (p === 'pumpfun') return loginMap.get(addr)?.status.state === 'logged_in';
    if (p) return siteLogins[p][addr]?.state === 'logged_in';
    return false;
  };

  const rows = useMemo<WalletRow[]>(() => {
    if (!account) return [];
    const out: WalletRow[] = [];
    for (const w of account.tradingWallets ?? []) {
      const extra = wallet.extra.find((x: any) => x.id === w.id);
      out.push({
        key: `tw:${w.id}`,
        name: w.label || `Portfel #${w.id}`,
        role: w.enabled ? 'trading' : 'trading-off',
        address: w.address,
        kind: w.kind,
        chain: extra?.chain || (w.kind === 'solana' ? 'solana' : 'bsc'),
        nativeSymbol: extra?.nativeSymbol || (w.kind === 'solana' ? 'SOL' : 'BNB'),
        balance: extra?.nativeBalance ?? null,
        usd: usdOf(extra?.nativeBalance ?? null, extra?.nativeUsd || (w.kind === 'solana' ? wallet.solUsd : wallet.evm?.nativeUsd) || 0),
        tier: w.tier ?? 'standard',
      });
    }
    return out.sort((a, b) => Number(isLogged(b.address)) - Number(isLogged(a.address)) || ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role));
  }, [account, names, wallet, botsLogin, siteLogins, sources]);
  const bnbUsdOfAddr = useBnbUsdOf(names);
  // cash FOMO z łańcucha (serwer odczytuje co ok. 2 min) — strona FOMO nie zawsze podaje go w stanie logowania
  const [fomoCash, setFomoCash] = useState<Record<string, number>>({});
  useEffect(() => {
    let alive = true;
    const load = () => api.get<Record<string, number>>('/api/callout/fomo-cash').then((r) => alive && setFomoCash(r)).catch(() => {});
    void load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  const cashOf = (address: string): number | undefined => fomoCash[address.toLowerCase()];

  // jeden wpis na profil: ta sama platforma, nazwa i poziom (np. FOMO — portfel Solany i BNB jednego konta) — karta
  // pokazuje wtedy oba adresy i salda; portfele bez platformy zostają osobno
  const profiles = useMemo<ProfileRow[]>(() => {
    const byKey = new Map<string, ProfileRow>();
    const out: ProfileRow[] = [];
    for (const r of rows) {
      const platform = platformOf(sources, r.address);
      const key = platform ? `${platform}|${r.name.toLowerCase()}|${r.tier}` : r.key;
      const g = byKey.get(key);
      if (g) g.wallets.push(r);
      else {
        const row: ProfileRow = { ...r, wallets: [r] };
        byKey.set(key, row);
        out.push(row);
      }
    }
    // Solana przed BNB w karcie
    for (const g of out) g.wallets.sort((a, b) => Number(a.kind === 'evm') - Number(b.kind === 'evm'));
    return out;
  }, [rows, sources]);
  // ten sam stan, który pokazuje wiersz profilu (platforma profilu + zalogowany portfel albo adres profilu) —
  // wcześniej nagłówek grupy liczył inaczej i pisał „zalogowane: 0” przy kontach „Zalogowany · w tle”
  const profileLogged = (r: ProfileRow) => {
    if (r.wallets.some((w) => isLogged(w.address))) return true;
    const p = platformOf(sources, r.address);
    if (p === 'pumpfun') return loginMap.get(r.address)?.status.state === 'logged_in';
    return p ? siteLogins[p][r.address]?.state === 'logged_in' : false;
  };

  const [tier, setTierState] = useState<WalletTier>(loadTier);
  const setTier = (v: WalletTier) => {
    setTierState(v);
    localStorage.setItem(TIER_KEY, v);
  };
  const [tab, setTab] = useState<LoginTab>('in');
  const [plat, setPlat] = useState<PlatformId | 'all'>('all');
  const [query, setQuery] = useState('');
  // nazwy użytkowników fomo: z konta, a po zapisie — świeża lista z odpowiedzi serwera
  const [savedFomo, setSavedFomo] = useState<Record<string, string> | null>(null);
  const fomoUsers = savedFomo ?? account?.walletFomoUsers ?? {};
  const [fomoEdit, setFomoEdit] = useState<{ address: string; name: string; value: string } | null>(null);
  const fomoParsed = fomoEdit ? parseFomoUser(fomoEdit.value) : null;
  const saveFomo = async () => {
    if (!fomoEdit) return;
    const updated = await api.put<AccountInfo>(`/api/account/wallet-meta/${fomoEdit.address}`, { fomoUser: fomoEdit.value.trim() ? fomoParsed : null });
    // starszy serwer pomija nieznane pole i odpowiada sukcesem — nie udajemy, że zapisano
    if (!updated.walletFomoUsers) throw new Error('Serwer działa na starszej wersji niż panel — zrestartuj go i zapisz ponownie.');
    setSavedFomo(updated.walletFomoUsers);
    setFomoEdit(null);
  };
  // poziom portfeli (zwykłe / premium) dzieli całą resztę widoku, tak jak w Konta; liczniki poziomów są ze wszystkich portfeli
  const tierCounts: Record<WalletTier, number> = {
    standard: profiles.filter((r) => r.tier === 'standard').length,
    premium: profiles.filter((r) => r.tier === 'premium').length,
  };
  const tierRows = profiles.filter((r) => r.tier === tier);
  // wybrana sieć: profile z portfelem tej sieci, a w karcie tylko te portfele
  const chainRows =
    chainKind === 'all'
      ? tierRows
      : tierRows.filter((r) => r.wallets.some((w) => w.kind === chainKind)).map((r) => ({ ...r, wallets: r.wallets.filter((w) => w.kind === chainKind) }));
  const platRows = plat === 'all' ? chainRows : chainRows.filter((r) => platformOf(sources, r.address) === plat);
  const inCount = platRows.filter(profileLogged).length;
  const counts: Record<LoginTab, number> = { all: platRows.length, in: inCount, out: platRows.length - inCount };
  // liczniki sieci liczone niezależnie od wyboru sieci (żeby przełączanie zakładek nie gubiło liczb pozostałych)
  const platOnlyRows = plat === 'all' ? tierRows : tierRows.filter((r) => platformOf(sources, r.address) === plat);
  const chainCounts: Record<ChainTab, number> = {
    all: platOnlyRows.length,
    solana: platOnlyRows.filter((r) => r.wallets.some((w) => w.kind === 'solana')).length,
    evm: platOnlyRows.filter((r) => r.wallets.some((w) => w.kind === 'evm')).length,
  };

  const q = query.trim().toLowerCase();
  const visible = platRows.filter((r) => {
    const tabOk = tab === 'all' || (tab === 'in') === profileLogged(r);
    const searchOk = !q || r.name.toLowerCase().includes(q) || r.wallets.some((w) => w.address.toLowerCase().includes(q));
    return tabOk && searchOk;
  });

  // zwinięte sekcje platform (zapamiętane)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(GROUPS_KEY) || '[]'));
    } catch {
      return new Set();
    }
  });
  // sortowanie kont w sekcji platformy po saldzie (strzałka w nagłówku): brak → malejąco → rosnąco → brak (zapamiętane)
  const [balSort, setBalSort] = useState<Record<string, 'desc' | 'asc'>>(() => {
    try {
      return JSON.parse(localStorage.getItem(BAL_SORT_KEY) || '{}');
    } catch {
      return {};
    }
  });
  const cycleBalSort = (id: string) => {
    const cur = balSort[id];
    const next = { ...balSort };
    if (!cur) next[id] = 'desc';
    else if (cur === 'desc') next[id] = 'asc';
    else delete next[id];
    setBalSort(next);
    try {
      localStorage.setItem(BAL_SORT_KEY, JSON.stringify(next));
    } catch {
      // bez zapisu — sortowanie działa do odświeżenia strony
    }
  };
  const toggleGroup = (id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
    localStorage.setItem(GROUPS_KEY, JSON.stringify([...next]));
  };
  // sekcja kont zwijana — stan zapamiętany (domyślnie rozwinięta)
  const toggleOpen = onToggle;
  // salda w dolarach (domyślnie) albo w SOL / BNB — wybór zapamiętany
  const [unit, setUnitState] = useState<BalanceUnit>(() => (localStorage.getItem(BALANCE_UNIT_KEY) === 'native' ? 'native' : 'usd'));
  const setUnit = (u: BalanceUnit) => {
    setUnitState(u);
    localStorage.setItem(BALANCE_UNIT_KEY, u);
  };
  const balanceText = (w: WalletRow) => {
    const cash = cashOf(w.address);
    if (w.balance === null && cash === undefined) return <span className="faint">—</span>;
    // FOMO: saldo = BNB + cash (USDC na Solanie konta), bo FOMO kupuje z cash
    if (cash !== undefined) {
      const title = `BNB ${w.usd !== null ? fmtUsd(w.usd) : '—'} + cash FOMO ${fmtUsd(cash)}`;
      return <span title={title}>{unit === 'usd' ? fmtUsd((w.usd ?? 0) + cash) : `${w.balance !== null ? fmtSol(w.balance, false, w.nativeSymbol) : '—'} + ${fmtUsd(cash)} cash`}</span>;
    }
    if (w.balance === null) return <span className="faint">—</span>;
    // bez kursu (np. sieć EVM bez ceny) — saldo w walucie sieci zamiast pustego pola
    return unit === 'usd' && w.usd !== null ? fmtUsd(w.usd) : fmtSol(w.balance, false, w.nativeSymbol);
  };
  const shownWallets = visible.flatMap((r) => r.wallets);
  const totalText = (() => {
    if (unit === 'usd') return fmtUsd(shownWallets.reduce((a, w) => a + (w.usd ?? 0) + (cashOf(w.address) ?? 0), 0));
    const bySymbol = new Map<string, number>();
    for (const w of shownWallets) if (w.balance !== null) bySymbol.set(w.nativeSymbol, (bySymbol.get(w.nativeSymbol) ?? 0) + w.balance);
    return [...bySymbol].map(([sym, v]) => fmtSol(v, false, sym)).join(' · ') || '—';
  })();
  const GROUP_ORDER: (PlatformId | 'none')[] = ['fomo', 'gmgn', 'pumpfun', 'none'];
  // saldo konta w USD jak w kolumnie salda: natywne + cash FOMO, po wszystkich portfelach profilu
  const rowUsd = (r: (typeof visible)[number]) => r.wallets.reduce((sum, w) => sum + (w.usd ?? 0) + (cashOf(w.address) ?? 0), 0);
  const groups = GROUP_ORDER.map((id) => {
    const dir = balSort[id];
    return {
      id,
      rows: visible
        .filter((r) => (platformOf(sources, r.address) ?? 'none') === id)
        .sort((a, b) =>
          dir
            ? (dir === 'desc' ? rowUsd(b) - rowUsd(a) : rowUsd(a) - rowUsd(b)) || a.name.localeCompare(b.name, 'pl')
            : Number(profileLogged(b)) - Number(profileLogged(a)) || a.name.localeCompare(b.name, 'pl'),
        ),
    };
  }).filter((g) => g.rows.length > 0);

  const loginBadge = (addr: string) => {
    const entry = loginMap.get(addr);
    if (!entry) return <Badge tone="gray">Nie sprawdzono</Badge>;
    const { status } = entry;
    if (status.state === 'verification') {
      return (
        <span style={{ cursor: 'pointer' }} title={status.message} onClick={() => onBotLogin(addr)}>
          <Badge tone="amber" dot pulse>Potwierdź Cloudflare</Badge>
        </span>
      );
    }
    const [label, tone] = LOGIN_LABEL[status.state];
    const waiting = tone === 'amber';
    return (
      <span title={status.state === 'logged_in' ? `Konto: ${status.account || '?'}` : status.message}>
        <Badge tone={tone} dot pulse={waiting}>
          {label}
          {status.state === 'logged_in' && status.background ? ' · w tle' : ''}
        </Badge>
      </span>
    );
  };

  const siteBadge = (site: SiteDef, addr: string) => {
    const status = siteLogins[site.id][addr];
    if (!status) return <Badge tone="gray">Nie sprawdzono</Badge>;
    if (status.state === 'verification') {
      return (
        <span style={{ cursor: 'pointer' }} title={status.message} onClick={() => void onSiteLogin(site, addr)}>
          <Badge tone="amber" dot pulse>Potwierdź Cloudflare</Badge>
        </span>
      );
    }
    const [label, tone] = SITE_LABEL[status.state];
    const cash = typeof status.cashUsd === 'number' ? status.cashUsd : site.id === 'fomo' ? cashOf(addr) : undefined;
    return (
      <span title={status.message}>
        <Badge tone={tone} dot pulse={tone === 'amber'}>
          {label}
          {status.state === 'logged_in' && status.background ? ' · w tle' : ''}
          {status.state === 'logged_in' && typeof cash === 'number' ? ` · ${usd(cash)} cash` : ''}
          {site.id === 'fomo' && bnbUsdOfAddr(addr) !== null ? ` · ${usd(bnbUsdOfAddr(addr)!)} BNB` : ''}
        </Badge>
      </span>
    );
  };

  return (
    !open ? (
      <button type="button" className="co-side-strip" onClick={toggleOpen} aria-expanded={false} title="Rozwiń listę kont">
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M5.25 3.5 8.75 7l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="co-side-strip-label">Konta</span>
        <span className="co-count">{profiles.length}</span>
        <span className="co-side-strip-total">{totalText}</span>
      </button>
    ) : (
    <section className={`panel co-wallets${open ? '' : ' closed'}`}>
      <div className="panel-head co-w-head">
        <button type="button" className="panel-title co-w-toggle" onClick={toggleOpen} aria-expanded={open} title={open ? 'Zwiń sekcję kont' : 'Rozwiń sekcję kont'}>
          <svg className="co-w-chev" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M3.5 5.25 7 8.75l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Konta<span className="co-count">{profiles.length}</span>
        </button>
        {rows.length > 0 && (
          <div className="co-w-unit">
            <div className="seg seg-sm" role="tablist" aria-label="Saldo w">
              {(['usd', 'native'] as const).map((u) => (
                <button key={u} role="tab" aria-selected={unit === u} className={unit === u ? 'on' : ''} onClick={() => setUnit(u)} title={u === 'usd' ? 'Salda w dolarach' : 'Salda w walucie sieci (SOL / BNB)'}>
                  {u === 'usd' ? '$' : 'SOL'}
                </button>
              ))}
            </div>
            <span className="co-w-total" title="Suma sald widocznych kont">
              razem {totalText}
            </span>
          </div>
        )}
        {open && rows.length > 6 && <input className="co-w-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Szukaj po nazwie lub adresie" spellCheck={false} aria-label="Szukaj konta" />}
      </div>
      {open && rows.length > 0 && (
        <div className="co-w-filters">
          <div className="co-w-frow">
            <span className="co-w-fgroup">
              <span className="co-w-flabel">Poziom</span>
              <div className="seg seg-sm" role="tablist" aria-label="Poziom kont">
                {TIER_TABS.map((t) => (
                  <button key={t} role="tab" aria-selected={tier === t} className={tier === t ? 'on' : ''} onClick={() => setTier(t)}>
                    {TIER_LABEL[t]} · {tierCounts[t]}
                  </button>
                ))}
              </div>
            </span>
            <span className="co-w-fgroup co-w-fright" title="Z tej sieci są wybierane i losowane konta w ręcznym calloucie">
              <span className="co-w-flabel">Sieć calloutów</span>
              <div className="seg seg-sm" aria-label="Sieć calloutów">
                {CHAIN_TABS.map((c) => (
                  <button key={c} className={chainKind === c ? 'on' : ''} onClick={() => setChainKind(c)}>
                    {CHAIN_LABEL[c]} · {chainCounts[c]}
                  </button>
                ))}
              </div>
            </span>
          </div>
          <div className="co-w-frow">
            <span className="co-w-fgroup">
              <span className="co-w-flabel">Logowanie</span>
              <div className="seg seg-sm">
                {TABS.map((t) => (
                  <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
                    {TAB_LABEL[t]} · {counts[t]}
                  </button>
                ))}
              </div>
            </span>
            <span className="co-w-fgroup co-w-fright">
              <span className="co-w-flabel">Platforma</span>
              <Dropdown
                value={plat}
                onChange={setPlat}
                ariaLabel="Filtruj po platformie"
                options={[
                  {
                    value: 'all' as const,
                    label: 'Wszystkie platformy',
                    icon: (
                      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" style={{ flex: 'none', color: 'var(--accent)' }}>
                        <rect x="2" y="2" width="6" height="6" rx="1.5" fill="currentColor" />
                        <rect x="10" y="2" width="6" height="6" rx="1.5" fill="currentColor" opacity="0.6" />
                        <rect x="2" y="10" width="6" height="6" rx="1.5" fill="currentColor" opacity="0.6" />
                        <rect x="10" y="10" width="6" height="6" rx="1.5" fill="currentColor" opacity="0.35" />
                      </svg>
                    ),
                  },
                  ...(['pumpfun', 'fomo', 'gmgn'] as const).map((p) => ({ value: p, label: PLATFORM_LABEL[p], icon: <SourceIcon id={p} size={18} /> })),
                ]}
              />
            </span>
          </div>
        </div>
      )}
      {open && (
      <div className="panel-body flush">
        {accountError ? (
          <div className="err-box small" style={{ margin: 14 }}>{accountError}</div>
        ) : !account ? (
          <Empty>Ładowanie…</Empty>
        ) : rows.length === 0 ? (
          <Empty>Brak portfeli — dodasz je w zakładce Konta.</Empty>
        ) : (
          <>
            {visible.length === 0 && (
              <Empty>
                {q
                  ? 'Żadne konto nie pasuje do wyszukiwania.'
                  : tierRows.length === 0
                    ? tier === 'premium'
                      ? 'Brak kont premium — przenieś je w zakładce Konta (zaznacz portfele → Przenieś do premium).'
                      : 'Wszystkie konta są oznaczone jako premium.'
                    : chainRows.length === 0
                      ? `Brak kont w sieci ${CHAIN_LABEL[chainKind]}.`
                      : platRows.length === 0
                        ? `Żadne konto ${chainKind === 'all' ? '' : `(${CHAIN_LABEL[chainKind]}) `}nie jest przypisane do ${PLATFORM_LABEL[plat as PlatformId]}.`
                        : tab === 'in'
                          ? 'Żadne konto nie jest teraz zalogowane na swojej platformie.'
                          : 'Wszystkie konta są zalogowane.'}
              </Empty>
            )}
            {groups.length > 0 && (
            <div className="co-w-groups">
            {groups.map((g) => {
              const open = !collapsed.has(g.id);
              const logged = g.rows.filter(profileLogged).length;
              return (
              <div key={g.id} className={`co-w-group${open ? '' : ' closed'}`}>
                <div style={{ position: 'relative' }}>
                <button className="co-w-ghead" onClick={() => toggleGroup(g.id)} aria-expanded={open} title={open ? 'Zwiń sekcję' : 'Rozwiń sekcję'}>
                  {g.id !== 'none' ? <SourceIcon id={g.id} size={22} /> : <span className="co-w-noplat">?</span>}
                  <span className="co-w-gname">{g.id === 'none' ? 'Bez platformy' : PLATFORM_LABEL[g.id]}</span>
                  <span className="co-w-gpill">
                    {g.rows.length} {kontLabel(g.rows.length)}
                  </span>
                  {g.id !== 'none' && (
                    <span className={`co-w-gpill${logged > 0 ? ' on' : ''}`}>
                      {logged === g.rows.length ? 'wszystkie zalogowane' : `zalogowane: ${logged}`}
                    </span>
                  )}
                  <svg className="co-w-chev" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                    <path d="M3.5 5.25 7 8.75l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
                {(() => {
                  const dir = balSort[g.id];
                  return (
                    <button
                      type="button"
                      onClick={() => cycleBalSort(g.id)}
                      title={dir === 'desc' ? 'Saldo: od największego — kliknij: od najmniejszego' : dir === 'asc' ? 'Saldo: od najmniejszego — kliknij: bez sortowania' : 'Sortuj po saldzie (od największego)'}
                      aria-label="Sortuj konta po saldzie"
                      style={{ position: 'absolute', right: 44, top: '50%', transform: 'translateY(-50%)', display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 6px', border: 0, borderRadius: 6, background: 'transparent', cursor: 'pointer', color: dir ? 'var(--ink)' : 'var(--muted)', fontSize: 12, fontWeight: 600 }}
                    >
                      saldo
                      <svg width="10" height="12" viewBox="0 0 10 12" aria-hidden="true">
                        <path d="M5 1 2 4.5h6z" fill="currentColor" opacity={dir === 'asc' ? 1 : 0.3} />
                        <path d="M5 11 2 7.5h6z" fill="currentColor" opacity={dir === 'desc' ? 1 : 0.3} />
                      </svg>
                    </button>
                  );
                })()}
                </div>
                {open && g.rows.map((r) => {
                  const platform = platformOf(sources, r.address);
                  const site = platform && platform !== 'pumpfun' ? SITES.find((x) => x.id === platform)! : null;
                  // stan logowania profilu: zalogowany portfel profilu (FOMO: Solana albo BNB), inaczej pierwszy
                  const sa = r.wallets.find((w) => isLogged(w.address))?.address ?? r.address;
                  const loginState = platform === 'pumpfun' ? loginMap.get(sa)?.status.state : site ? siteLogins[site.id][sa]?.state : undefined;
                  const needsLogin = !!platform && loginState !== 'logged_in' && loginState !== 'verification';
                  // profil fomo jest pod nazwą użytkownika (nie adresem portfela) — bez zapisanej nazwy prowadzimy na stronę główną
                  const fomoUser = fomoUsers[r.address.toLowerCase()];
                  const platformUrl =
                    platform === 'pumpfun' ? `https://pump.fun/profile/${r.address}` : platform === 'gmgn' ? `https://gmgn.ai/sol/address/${r.address}` : platform === 'fomo' ? fomoProfileUrl(fomoUser) : null;
                  return (
                    <div key={r.key} className={`co-w-row${r.role === 'trading-off' ? ' off' : ''}`}>
                      <span className="co-w-av" title={platform ? PLATFORM_LABEL[platform] : 'Brak platformy'}>
                        {platform ? <SourceIcon id={platform} size={20} /> : <span className="co-w-noplat">?</span>}
                      </span>
                      <div className="co-w-who">
                        <div className="co-w-name" title={r.name}>
                          {r.name}
                          {r.role === 'trading-off' && <span className="co-w-off">wyłączony</span>}
                        </div>
                        <div className="co-w-addrs">
                          {r.wallets.map((w) => (
                            <span key={w.key} className="co-w-addr">
                              {r.wallets.length > 1 && <span className="co-w-chain">{w.kind === 'evm' ? 'BNB' : 'SOL'}</span>}
                              <button className="co-w-copy mono" title={`${w.address} — kliknij, żeby skopiować`} onClick={() => void navigator.clipboard.writeText(w.address).then(() => toast('Skopiowano adres', 'ok'))}>
                                {shortAddr(w.address)}
                              </button>
                              <ExtLink className="co-w-exp" href={addressUrl(w.chain, w.address, 'address')} title="Otwórz w eksploratorze">
                                ↗
                              </ExtLink>
                            </span>
                          ))}
                        </div>
                      </div>
                      <div className="co-w-state">
                        {platform ? (
                          platform === 'pumpfun' ? loginBadge(sa) : siteBadge(site!, sa)
                        ) : (
                          <span className="small warn-text" title="Konta → ✎ przy portfelu → Platforma">
                            Przypisz platformę w zakładce Konta
                          </span>
                        )}
                        {needsLogin && (
                          <ActionButton
                            className="btn-sm btn-primary"
                            onClick={() => (platform === 'pumpfun' ? onBotLogin(sa) : onSiteLogin(site!, sa))}
                            title={`Otwórz okno Chrome tego konta i zaloguj się ręcznie na ${PLATFORM_LABEL[platform!]} — potem konto przejdzie w tło`}
                          >
                            Zaloguj
                          </ActionButton>
                        )}
                      </div>
                      <div className="co-w-bal">
                        {r.wallets.map((w) => (
                          <div key={w.key}>{balanceText(w)}</div>
                        ))}
                      </div>
                      <div className="co-w-actions">
                        {platformUrl && platform && (
                          <button className="co-w-link" title={platform === 'fomo' ? (fomoUser ? `Profil @${fomoUser} na FOMO` : 'Otwórz stronę główną FOMO — dodaj nazwę użytkownika, żeby prowadzić na profil') : `To konto na ${PLATFORM_LABEL[platform]}`} onClick={() => void openExternal(platformUrl)}>
                            Profil ↗
                          </button>
                        )}
                        {platform === 'fomo' && (
                          <button className="co-w-link" title="Nazwa użytkownika tego konta na FOMO" onClick={() => setFomoEdit({ address: r.address, name: r.name, value: fomoUser ?? '' })}>
                            {fomoUser ? '✎' : '+ Nazwa'}
                          </button>
                        )}
                        {platform === 'gmgn' && (
                          <ActionButton
                            className="co-w-link co-w-x"
                            title="Otwiera okno tego profilu GMGN na Twoim ekranie serwera — podłącz w nim X (Twitter), żeby konto mogło wstawiać callouty. Po skończeniu zamknij okno."
                            onClick={async () => {
                              const res = await api.post<{ status: 'ok' | 'busy'; message: string }>('/api/callout/gmgn-window', { address: sa });
                              toast(res.message, res.status === 'ok' ? 'ok' : 'info', 10000);
                            }}
                          >
                            Podłącz X
                          </ActionButton>
                        )}
                        {platform === 'fomo' && (
                          <ActionButton
                            className="co-w-link"
                            title="Otwiera okno tego konta FOMO na Twoim ekranie serwera (Mój ekran) — do sprawdzenia konta albo ręcznego Thesis. Po skończeniu zamknij okno."
                            onClick={async () => {
                              const res = await api.post<{ status: 'ok' | 'busy'; message: string }>('/api/callout/fomo-window', { address: sa });
                              toast(res.message, res.status === 'ok' ? 'ok' : 'info', 10000);
                            }}
                          >
                            Okno
                          </ActionButton>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              );
            })}
            </div>
            )}
          </>
        )}
      </div>
      )}
      {fomoEdit && (
        <Modal
          title={`Profil FOMO — ${fomoEdit.name}`}
          onClose={() => setFomoEdit(null)}
          footer={
            <>
              <button className="btn" onClick={() => setFomoEdit(null)}>
                Anuluj
              </button>
              <ActionButton className="btn-primary" onClick={saveFomo} disabled={!!fomoEdit.value.trim() && !fomoParsed}>
                Zapisz
              </ActionButton>
            </>
          }
        >
          <input value={fomoEdit.value} onChange={(e) => setFomoEdit({ ...fomoEdit, value: e.target.value })} placeholder="nazwa-uzytkownika albo link fomo.family/…" aria-label="Nazwa użytkownika na FOMO" spellCheck={false} autoFocus />
          {fomoEdit.value.trim() ? (
            fomoParsed ? (
              <span className="small muted">Link: {fomoProfileUrl(fomoParsed)}</span>
            ) : (
              <div className="err-box small">Wpisz samą nazwę użytkownika albo link do profilu.</div>
            )
          ) : (
            <span className="muted">Puste pole usuwa zapisaną nazwę.</span>
          )}
        </Modal>
      )}
    </section>
    )
  );
}