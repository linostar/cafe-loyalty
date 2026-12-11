-- migration: expand
-- pg-boss 12.41's schema (version 48): getMigrationPlans('pgboss', 46) from pg-boss 12.41.0, the steps of 12.39
-- (version 47: schedule.sent_on) and 12.40 (version 48: queue.paused_on), less pg-boss's own BEGIN/COMMIT, lock,
-- timeouts and version guard, as 0026 took them (the migrator runs each file once, in one transaction, under its own
-- lock). Both columns are nullable and added without a default, so neither rewrites its table. 0007's grants cover
-- them (table-wide on every pgboss table).
-- A release from before pg-boss 12.41 refuses this version: its worker runs without the queue and so does its server
-- (README, Job queue), so a rollback past it still serves; stamps are recorded and pass updates wait for a worker of
-- the matching release.

ALTER TABLE pgboss.schedule ADD COLUMN IF NOT EXISTS sent_on timestamp with time zone;
ALTER TABLE pgboss.queue ADD COLUMN IF NOT EXISTS paused_on timestamp with time zone;

UPDATE pgboss.version SET version = '48';
