CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_devices_account_active
  ON devices(account_id, revoked_at);

-- Enforce the three-device cap inside SQLite so concurrent logins cannot bypass it.
CREATE TRIGGER IF NOT EXISTS enforce_three_active_devices
BEFORE INSERT ON devices
WHEN (SELECT COUNT(*) FROM devices
      WHERE account_id = NEW.account_id AND revoked_at IS NULL) >= 3
BEGIN
  SELECT RAISE(ABORT, 'device_limit_reached');
END;
