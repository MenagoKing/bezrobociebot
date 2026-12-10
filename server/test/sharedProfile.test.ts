import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SiteCalloutManager, sharedProfileDir } from '../src/services/siteCalloutBrowser.ts';

// To samo konto strony (np. FOMO) dla portfela BNB i Solana: katalog profilu jednego portfela jest dowiązaniem do
// profilu drugiego — oba portfele dostają tę samą przeglądarkę (jeden Chrome na profil, jedno logowanie).
test('wspólny profil: portfel z dowiązaniem do profilu innego portfela dostaje tę samą przeglądarkę', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'soldesk-shared-'));
  try {
    const root = path.join(data, 'fomo-chrome');
    const evm = '0x123770D96a9bE17113be697033c97379AD35d625';
    const sol = '6QA4HpRWV2pWoJtx7hx8Xyw8smoPAYYTf2Ke3WdDqK3t';
    const other = 'FaRwnv8NiQwMJrGW6fQXhRgMjtLz4qKSo86umL8yvSWS';
    fs.mkdirSync(path.join(root, evm), { recursive: true });
    fs.symlinkSync(path.join(root, evm), path.join(root, sol), process.platform === 'win32' ? 'junction' : 'dir');

    assert.equal(sharedProfileDir(path.join(root, evm)), path.join(root, evm), 'zwykły katalog — bez zmian');
    assert.equal(sharedProfileDir(path.join(root, sol)), fs.realpathSync(path.join(root, evm)), 'dowiązanie → profil docelowy');
    assert.equal(sharedProfileDir(path.join(root, other)), path.join(root, other), 'brak katalogu — bez zmian');

    const site = { name: 'Test', defaultBaseUrl: 'https://example.test', homePath: '/', profileDirName: 'fomo-chrome' };
    const mgr = new SiteCalloutManager(site as never, data, { headless: true });
    const get = (a: string) => (mgr as unknown as { get(a: string): unknown }).get(a);
    assert.equal(get(sol), get(evm), 'oba portfele — jedna przeglądarka');
    assert.notEqual(get(other), get(evm), 'inny portfel — osobna przeglądarka');
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});
