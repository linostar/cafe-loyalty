-- migration: expand
-- Two messages a day (the product owner's decision, 2026-12-23): a café may send at most two messages for each send
-- day, where 0046 allowed one. day_slot is the message's place in its day, 1 or 2, and is unique within the café's day,
-- so the database itself still refuses a third message, and two sends at once for the same place. The messages made so
-- far were the only one of their day: the default gives them the first place.
--
-- Safe for the previous release: it never names day_slot, so a message it saves takes the first place, and its server
-- refuses a message for a day that has any, before the key is asked. The new key is there before the old one goes.
-- The table is small (a row for each café and day at most), so the CHECK and the key are made in place.
-- Runs as cl_owner with search_path = app.

ALTER TABLE cafe_messages ADD COLUMN day_slot smallint NOT NULL DEFAULT 1;
ALTER TABLE cafe_messages ADD CONSTRAINT cafe_messages_day_slot_check CHECK (day_slot BETWEEN 1 AND 2);
ALTER TABLE cafe_messages ADD CONSTRAINT cafe_messages_send_day_slot_key UNIQUE (cafe_id, send_day, day_slot);
ALTER TABLE cafe_messages DROP CONSTRAINT cafe_messages_send_day_key;
