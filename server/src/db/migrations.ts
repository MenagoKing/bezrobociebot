// Każdy element tablicy to jedna migracja; nowe dopisuj na końcu, istniejących nie zmieniaj.
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    section TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE presets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('trading', 'analysis')),
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (kind, name)
  );

  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE account (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'pumpfun',
    wallet_address TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );
  INSERT INTO account (id, updated_at) VALUES (1, 0);

  CREATE TABLE secrets (
    name TEXT PRIMARY KEY,
    ciphertext TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_address TEXT NOT NULL,
    token_name TEXT NOT NULL,
    token_symbol TEXT NOT NULL,
    pair_address TEXT NOT NULL,
    token_json TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('paper', 'live')),
    data_source TEXT NOT NULL CHECK (data_source IN ('live', 'simulated')),
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    start_capital_sol REAL NOT NULL,
    start_capital_usd REAL NOT NULL,
    start_sol_usd REAL NOT NULL,
    paper_balance_sol REAL NOT NULL DEFAULT 0,
    rent_paid_sol REAL NOT NULL DEFAULT 0,
    config_snapshot TEXT NOT NULL,
    summary TEXT
  );
  CREATE INDEX idx_sessions_status ON sessions(status);

  CREATE TABLE positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    opened_at INTEGER NOT NULL,
    closed_at INTEGER,
    amount REAL NOT NULL,
    decimals INTEGER NOT NULL DEFAULT 6,
    entry_price_sol REAL NOT NULL,
    entry_price_usd REAL NOT NULL,
    cost_sol REAL NOT NULL,
    peak_price_sol REAL NOT NULL,
    exit_price_sol REAL,
    exit_price_usd REAL,
    proceeds_sol REAL,
    realized_pnl_sol REAL,
    realized_pnl_usd REAL,
    fees_sol REAL NOT NULL DEFAULT 0,
    exit_reason TEXT
  );
  CREATE INDEX idx_positions_session ON positions(session_id, status);

  CREATE TABLE trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    position_id INTEGER NOT NULL REFERENCES positions(id),
    side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    ts INTEGER NOT NULL,
    price_sol REAL NOT NULL,
    price_usd REAL NOT NULL,
    amount REAL NOT NULL,
    value_sol REAL NOT NULL,
    value_usd REAL NOT NULL,
    fee_sol REAL NOT NULL DEFAULT 0,
    network_fee_sol REAL NOT NULL DEFAULT 0,
    sol_usd REAL NOT NULL,
    tx_signature TEXT,
    mode TEXT NOT NULL,
    reason TEXT NOT NULL
  );
  CREATE INDEX idx_trades_session ON trades(session_id, ts);

  CREATE TABLE orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    value_sol REAL,
    position_id INTEGER,
    reason TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    error TEXT,
    tx_signature TEXT,
    trade_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_orders_status ON orders(status, next_attempt_at);

  CREATE TABLE equity_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    ts INTEGER NOT NULL,
    balance_sol REAL NOT NULL,
    positions_value_sol REAL NOT NULL,
    equity_sol REAL NOT NULL,
    equity_usd REAL NOT NULL,
    sol_usd REAL NOT NULL
  );
  CREATE INDEX idx_equity_session ON equity_snapshots(session_id, ts);

  -- callout_templates / callouts: po usuniętym Callout Managerze; zostają, żeby nie zmieniać historii migracji
  CREATE TABLE callout_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'ogólne',
    event TEXT NOT NULL CHECK (event IN ('buy', 'sell', 'close_profit', 'close_loss')),
    body TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    weight INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE callouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    template_id INTEGER,
    session_id INTEGER,
    trade_id INTEGER,
    event TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE INDEX idx_callouts_status ON callouts(status, created_at);

  CREATE TABLE errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    context TEXT,
    acknowledged INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_errors_ts ON errors(ts);

  CREATE TABLE admin (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE auth_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT
  );
  `,
  // 2: obsługa wielu sieci (Solana + EVM)
  `
  ALTER TABLE sessions ADD COLUMN chain TEXT NOT NULL DEFAULT 'solana';
  ALTER TABLE sessions ADD COLUMN native_symbol TEXT NOT NULL DEFAULT 'SOL';
  ALTER TABLE account ADD COLUMN evm_wallet_address TEXT NOT NULL DEFAULT '';
  `,
  // 3: archiwum poprzednich portfeli bota — klucz zostaje zaszyfrowany tak samo jak w secrets (AAD = nazwa sekretu)
  `
  CREATE TABLE wallet_archive (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('solana', 'evm')),
    address TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    archived_at INTEGER NOT NULL
  );
  CREATE INDEX idx_wallet_archive_kind ON wallet_archive(kind, archived_at);
  `,
  // 4: dodatkowe portfele handlowe (klucz szyfrowany jak w secrets, AAD = nazwa sekretu portfela danej sieci)
  //    oraz przypisanie pozycji i zleceń do portfela (0 = główny portfel bota)
  `
  CREATE TABLE trading_wallets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('solana', 'evm')),
    label TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_trading_wallets_address ON trading_wallets(kind, lower(address));
  ALTER TABLE positions ADD COLUMN wallet_id INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE orders ADD COLUMN wallet_id INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX idx_positions_wallet ON positions(session_id, wallet_id, status);
  `,
  // 5: własne szablony tekstów calloutów (zakładka Callout; użytkownik publikuje je sam)
  `
  CREATE TABLE callout_snippets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // 6: szablon startowy jako zwykły wpis (można go edytować i usunąć jak pozostałe)
  `
  INSERT INTO callout_snippets (name, body, created_at, updated_at) VALUES (
    'Moja pozycja',
    '{ticker} — I''m in at {entry_price}, now {pnl_pct}. I hold this token, not financial advice.',
    CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000
  );
  `,
  // 7: login i hasło do pump.fun przypisane do portfela bota (hasło szyfrowane jak sekrety, AAD = pumpfun_password:<adres>)
  `
  CREATE TABLE bot_logins (
    address TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    password_ct TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  // 8: rozstrzyganie transakcji o niepewnym wyniku — nonce (EVM) / ważność blockhasha (Solana) i okno ponownego sprawdzania
  `
  ALTER TABLE orders ADD COLUMN tx_meta TEXT;
  ALTER TABLE orders ADD COLUMN recheck_until INTEGER;
  CREATE INDEX idx_orders_recheck ON orders(recheck_until) WHERE recheck_until IS NOT NULL;
  `,
  // 9: nazwa i platforma portfela (wcześniej tylko w localStorage przeglądarki — ginęły przy zmianie adresu panelu); klucz = adres małymi literami
  `
  CREATE TABLE wallet_meta (
    address TEXT PRIMARY KEY,
    name TEXT,
    source TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  // 10: koniec osobnych „botów” — panel ma tylko portfele handlowe. Aktywny bot Solany staje się włączonym portfelem
  //     handlowym, a boty w rezerwie (archiwum) — wyłączonymi. Zaszyfrowany klucz przechodzi bez zmian (AAD to w obu
  //     tabelach 'wallet_private_key'). Otwarte pozycje i niezakończone zlecenia live z portfela głównego (id 0)
  //     dostają id nowego portfela, żeby sprzedaż nadal szła z właściwego klucza. Portfele EVM zostają bez zmian.
  `
  INSERT INTO trading_wallets (kind, label, address, ciphertext, enabled, created_at)
  SELECT 'solana', COALESCE(substr((SELECT m.name FROM wallet_meta m WHERE m.address = lower(a.wallet_address)), 1, 40), 'Bot'),
         a.wallet_address, s.ciphertext, 1, s.updated_at
    FROM account a JOIN secrets s ON s.name = 'wallet_private_key'
   WHERE a.id = 1 AND a.wallet_address <> ''
     AND NOT EXISTS (SELECT 1 FROM trading_wallets t WHERE t.kind = 'solana' AND lower(t.address) = lower(a.wallet_address));

  UPDATE positions
     SET wallet_id = (SELECT t.id FROM trading_wallets t JOIN account a ON a.id = 1 WHERE t.kind = 'solana' AND lower(t.address) = lower(a.wallet_address))
   WHERE wallet_id = 0 AND status = 'open'
     AND session_id IN (SELECT id FROM sessions WHERE mode = 'live' AND chain = 'solana')
     AND EXISTS (SELECT 1 FROM secrets WHERE name = 'wallet_private_key')
     AND EXISTS (SELECT 1 FROM trading_wallets t JOIN account a ON a.id = 1 WHERE a.wallet_address <> '' AND t.kind = 'solana' AND lower(t.address) = lower(a.wallet_address));

  UPDATE orders
     SET wallet_id = (SELECT t.id FROM trading_wallets t JOIN account a ON a.id = 1 WHERE t.kind = 'solana' AND lower(t.address) = lower(a.wallet_address))
   WHERE wallet_id = 0 AND (status IN ('pending', 'executing') OR recheck_until IS NOT NULL)
     AND session_id IN (SELECT id FROM sessions WHERE mode = 'live' AND chain = 'solana')
     AND EXISTS (SELECT 1 FROM secrets WHERE name = 'wallet_private_key')
     AND EXISTS (SELECT 1 FROM trading_wallets t JOIN account a ON a.id = 1 WHERE a.wallet_address <> '' AND t.kind = 'solana' AND lower(t.address) = lower(a.wallet_address));

  DELETE FROM secrets
   WHERE name = 'wallet_private_key'
     AND EXISTS (SELECT 1 FROM trading_wallets t JOIN account a ON a.id = 1 WHERE a.wallet_address <> '' AND t.kind = 'solana' AND lower(t.address) = lower(a.wallet_address));
  UPDATE account SET wallet_address = '' WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM secrets WHERE name = 'wallet_private_key');

  INSERT INTO trading_wallets (kind, label, address, ciphertext, enabled, created_at)
  SELECT 'solana', COALESCE(substr((SELECT m.name FROM wallet_meta m WHERE m.address = lower(w.address)), 1, 40), 'Bot (rezerwa)'),
         w.address, w.ciphertext, 0, w.archived_at
    FROM wallet_archive w
   WHERE w.kind = 'solana' AND w.address NOT LIKE '(%'
     AND w.id = (SELECT max(w2.id) FROM wallet_archive w2 WHERE w2.kind = 'solana' AND lower(w2.address) = lower(w.address))
     AND NOT EXISTS (SELECT 1 FROM trading_wallets t WHERE t.kind = 'solana' AND lower(t.address) = lower(w.address))
   ORDER BY w.archived_at, w.id;
  DELETE FROM wallet_archive
   WHERE kind = 'solana'
     AND EXISTS (SELECT 1 FROM trading_wallets t WHERE t.kind = 'solana' AND lower(t.address) = lower(wallet_archive.address));
  `,
  // nazwa użytkownika fomo przy portfelu — do linku fomo.family/<nazwa>
  `
  ALTER TABLE wallet_meta ADD COLUMN fomo_user TEXT;
  `,
  // pusta migracja: numer zajęty przez usuniętą funkcję — część baz ma już tę wersję, więc nie usuwać
  `
  SELECT 1;
  `,
  // poziom portfela handlowego: zwykły (małe kwoty) albo premium (własne, większe kwoty i limity — Ustawienia → Handel)
  `
  ALTER TABLE trading_wallets ADD COLUMN tier TEXT NOT NULL DEFAULT 'standard';
  `,
  // sesja handluje portfelami jednego poziomu (zwykłe albo premium) — z nich też idą callouty
  `
  ALTER TABLE sessions ADD COLUMN wallet_tier TEXT NOT NULL DEFAULT 'standard';
  `,
  // sekcje szablonów i zdjęć calloutów: dotychczasowe szablony to sekcja 1; bot losuje z aktywnej (meta callout.section)
  `
  CREATE TABLE callout_sections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  INSERT INTO callout_sections (id, name, created_at) VALUES (1, 'Sekcja 1', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  ALTER TABLE callout_snippets ADD COLUMN section_id INTEGER NOT NULL DEFAULT 1;
  CREATE INDEX idx_callout_snippets_section ON callout_snippets(section_id);
  `,
  // jakość wykonania transakcji live: wycena Jupitera vs faktycznie uzyskana kwota (JSON ExecQuality)
  `
  ALTER TABLE trades ADD COLUMN exec_json TEXT;
  `,
  // grupa portfela w obrębie platformy (np. 'generated' = konta pump.fun wygenerowane hurtowo w panelu — osobna podzakładka)
  `
  ALTER TABLE wallet_meta ADD COLUMN wallet_group TEXT;
  `,
  // wolumen calloutów poza księgą sesji: zakupy robione przez stronę platformy / bota poza sesją (FOMO za USDC,
  // pump.fun „kup za”, GMGN z salda portfela) i sprzedaż tych tokenów po calloucie — do statystyk wolumenu
  `
  CREATE TABLE callout_volume (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    session_id INTEGER,
    platform TEXT NOT NULL,
    account TEXT,
    chain TEXT NOT NULL,
    token_address TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    usd REAL NOT NULL
  );
  CREATE INDEX idx_callout_volume_ts ON callout_volume(ts);
  CREATE INDEX idx_callout_volume_session ON callout_volume(session_id);
  `,
  // każda próba publikacji calloutu (status 'ready' = opublikowany) — do liczby calloutów w sesji i statystyk
  `
  CREATE TABLE callout_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    session_id INTEGER,
    platform TEXT NOT NULL,
    account TEXT,
    chain TEXT NOT NULL,
    token_address TEXT NOT NULL,
    status TEXT NOT NULL
  );
  CREATE INDEX idx_callout_events_ts ON callout_events(ts);
  CREATE INDEX idx_callout_events_session ON callout_events(session_id);
  CREATE INDEX idx_positions_closed ON positions(closed_at);
  CREATE INDEX idx_positions_opened ON positions(opened_at);
  CREATE INDEX idx_trades_ts ON trades(ts);
  CREATE INDEX idx_trades_position ON trades(position_id);
  `,
];
