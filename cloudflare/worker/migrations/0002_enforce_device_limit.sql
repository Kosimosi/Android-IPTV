-- Apply this migration to an existing retrotv-auth database.
-- It enforces the three-active-device cap atomically, including concurrent sign-ins.
CREATE TRIGGER IF NOT EXISTS enforce_three_active_devices
BEFORE INSERT ON devices
WHEN (SELECT COUNT(*) FROM devices
      WHERE account_id = NEW.account_id AND revoked_at IS NULL) >= 3
BEGIN
  SELECT RAISE(ABORT, 'device_limit_reached');
END;
