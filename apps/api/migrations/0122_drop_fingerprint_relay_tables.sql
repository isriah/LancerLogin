-- Drop the kiosk-to-kiosk fingerprint relay (ledger N31).
--
-- Migration 0055 created three tables for kiosks to pass encrypted fingerprint envelopes to each other:
-- kiosk_fingerprint_sync, kiosk_fingerprint_keys and kiosk_fingerprint_deliveries. PR 356 retired the relay (its
-- endpoints answer 410 and the kiosk poll reports it disabled without reading these tables), so nothing reads them any
-- more. They were never part of a dashboard backup: Attendance listed them as non-portable.
--
-- Triggers on other tables write to them, so those go first: an UPDATE of a kiosk, a member or a module row would
-- otherwise fail with "no such table" once the tables are gone. The triggers on the three tables themselves (0055 and
-- 0059) and their indexes go with the tables; they are named here as well so the intent is plain. Children are dropped
-- before parents so no foreign key is left pointing at a dropped table.
--
-- The previous Worker never reads these tables. It writes them in two places: the fingerprint reset request and the
-- Attendance retained-data cleanup. A dashboard update holds maintenance from this migration until the new Worker is
-- live (non-GET requests answer 503, scheduler slices skip), so neither runs then. Outside that window the previous
-- Worker can still meet the dropped tables: a workflow upgrade applies migrations before deploying without maintenance,
-- and a recovery can clear maintenance with the previous Worker still deployed. Then a fingerprint reset fails with
-- "no such table" and writes nothing (its batch is atomic), and the cleanup records retry-required, which the new
-- Worker finishes. Both end once the new Worker is live. Migration 0092 dropped a retired table the same way.
DROP TRIGGER IF EXISTS fingerprint_kiosk_revoked;
DROP TRIGGER IF EXISTS fingerprint_module_revoked;
DROP TRIGGER IF EXISTS fingerprint_module_deleted;
DROP TRIGGER IF EXISTS fingerprint_member_revoked;

DROP TRIGGER IF EXISTS fingerprint_key_authority;
DROP TRIGGER IF EXISTS fingerprint_delivery_authority;
DROP TRIGGER IF EXISTS fingerprint_delivery_identity_immutable;
DROP TRIGGER IF EXISTS fingerprint_key_immutable;
DROP TRIGGER IF EXISTS fingerprint_sync_revoked;
DROP TRIGGER IF EXISTS fingerprint_key_reset_pending;
DROP TRIGGER IF EXISTS fingerprint_delivery_reset_pending;

DROP TABLE IF EXISTS kiosk_fingerprint_deliveries;
DROP TABLE IF EXISTS kiosk_fingerprint_keys;
DROP TABLE IF EXISTS kiosk_fingerprint_sync;
