-- Identity, sessions, onboarding and per-user model endpoints for beacon.
-- No domain data (wallets, ledgers, contests, jobs) lives here; those stay in their own repositories.

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT UNIQUE,
  github_login TEXT COLLATE NOCASE UNIQUE,
  role TEXT NOT NULL DEFAULT 'guest' CHECK (role IN ('owner', 'member', 'guest')),
  role_checked_at TEXT,
  onboarding_state TEXT NOT NULL DEFAULT 'start' CHECK (onboarding_state IN ('start', 'github', 'model', 'ready')),
  active_endpoint_id TEXT,
  pending_action TEXT,
  pending_expires_at TEXT,
  usage_date TEXT,
  usage_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE oauth_states (
  state TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('bot', 'web')),
  code_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE links (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX links_user ON links(user_id);

CREATE TABLE model_endpoints (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  key_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX model_endpoints_user ON model_endpoints(user_id);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL
);
CREATE INDEX audit_user ON audit(user_id);
