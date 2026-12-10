-- migration: expand
-- Push notifications from the owner (design 2026-12-10): the owner writes a short message of at most 150 characters
-- and it goes to the customers' wallet passes, at most one message for each café and day (send_day, in the café's time
-- zone). cafe_messages holds each message and, once the worker has sent it, when it finished, how many cards it
-- reached and how many of them were notified (the rest only had the message shown on their pass). card_messages holds
-- one row for each card the message reached, with whether that card was notified, so a pass can show the card's
-- latest message. A resent message names the one it repeats (resent_from).
--
-- A card's message marks the card's current passes changed in the database itself, as announcements do (migration
-- 0013): whatever makes the change queues their updates in the same transaction. Deleting a card deletes its rows in
-- card_messages (AC 9); the messages stay, as the history must stay when an owner account goes (created_by has no
-- foreign key, as audit_log.actor_id has none).
-- Runs as cl_owner with search_path = app.

CREATE TABLE cafe_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cafe_id uuid NOT NULL REFERENCES cafes (id),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 150),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The café's local day the message goes out on: one message for each café and day.
  send_day date NOT NULL,
  resent_from uuid,
  -- Set together by the worker when the send is done; all null while the message waits or is sending.
  finished_at timestamptz,
  recipients integer,
  notified integer,
  CONSTRAINT cafe_messages_cafe_id_id_key UNIQUE (cafe_id, id),
  CONSTRAINT cafe_messages_send_day_key UNIQUE (cafe_id, send_day),
  CONSTRAINT cafe_messages_resent_from_fkey FOREIGN KEY (cafe_id, resent_from) REFERENCES cafe_messages (cafe_id, id),
  CONSTRAINT cafe_messages_finished_check CHECK (
    (finished_at IS NULL AND recipients IS NULL AND notified IS NULL)
    OR (finished_at IS NOT NULL AND recipients IS NOT NULL AND notified IS NOT NULL AND 0 <= notified AND notified <= recipients)
  )
);

CREATE TABLE card_messages (
  cafe_id uuid NOT NULL,
  message_id uuid NOT NULL,
  card_id uuid NOT NULL,
  -- Whether this card's pass notifies for the message (it may not, under the daily cap of one notifying update).
  notify boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, card_id),
  CONSTRAINT card_messages_message_fkey FOREIGN KEY (cafe_id, message_id) REFERENCES cafe_messages (cafe_id, id) ON DELETE CASCADE,
  CONSTRAINT card_messages_card_fkey FOREIGN KEY (cafe_id, card_id) REFERENCES cards (cafe_id, id) ON DELETE CASCADE
);

-- A card's latest message (the one its passes show).
CREATE INDEX card_messages_card_idx ON card_messages (card_id, created_at DESC);

-- When a Google pass last had a notifying write for a message, set before the write is attempted: a retry never
-- notifies twice.
ALTER TABLE google_passes ADD COLUMN message_notified_at timestamptz;

-- A message to a card marks the card's current passes changed (touch_offer_passes, migration 0013). Runs as the
-- caller, under its café.
CREATE FUNCTION touch_messaged_passes() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = app, pg_temp
  AS $$
BEGIN
  PERFORM touch_offer_passes(ARRAY(SELECT card_id FROM messaged));
  RETURN NULL;
END
$$;

CREATE TRIGGER card_messages_touch_passes AFTER INSERT ON card_messages
  REFERENCING NEW TABLE AS messaged
  FOR EACH STATEMENT EXECUTE FUNCTION touch_messaged_passes();

ALTER TABLE cafe_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE cafe_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY cafe_isolation ON cafe_messages TO cl_app
  USING (cafe_id = current_cafe_id()) WITH CHECK (cafe_id = current_cafe_id());

ALTER TABLE card_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE card_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY cafe_isolation ON card_messages TO cl_app
  USING (cafe_id = current_cafe_id()) WITH CHECK (cafe_id = current_cafe_id());

-- The worker's message job visits the cafés that have a message to send, which the app role cannot list: like
-- cafes_for_win_back (migration 0014, whose policy lets cl_owner read cafés), this function runs as cl_owner and
-- returns ids only, each with whether the café's local time is within the delivery hours [from_hour, to_hour). The
-- policy below lets cl_owner see only the messages not yet finished; each café's send is then done inside withCafe.
CREATE POLICY messages_due ON cafe_messages FOR SELECT TO cl_owner USING (finished_at IS NULL);

CREATE FUNCTION cafes_with_due_messages(from_hour integer, to_hour integer)
  RETURNS TABLE (cafe_id uuid, in_hours boolean)
  -- STRICT, as undelivered_passes; the filter repeats the policy's own, so a later cl_owner policy cannot widen it.
  LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = app, pg_temp
  AS $$
  SELECT cafes.id,
         extract(hour FROM now() AT TIME ZONE cafes.time_zone) >= from_hour AND extract(hour FROM now() AT TIME ZONE cafes.time_zone) < to_hour
    FROM cafes
   WHERE EXISTS (
     SELECT 1 FROM cafe_messages
      WHERE cafe_messages.cafe_id = cafes.id
        AND cafe_messages.finished_at IS NULL
        AND cafe_messages.send_day <= (now() AT TIME ZONE cafes.time_zone)::date
   )
   ORDER BY cafes.created_at, cafes.id
  $$;

-- Runtime privileges. The app never deletes a message (card rows go with their card); a message is only marked
-- finished.
GRANT SELECT, INSERT ON cafe_messages TO cl_app;
GRANT UPDATE (finished_at, recipients, notified) ON cafe_messages TO cl_app;
GRANT SELECT, INSERT ON card_messages TO cl_app;
GRANT UPDATE (message_notified_at) ON google_passes TO cl_app;
REVOKE ALL ON FUNCTION touch_messaged_passes() FROM PUBLIC;
REVOKE ALL ON FUNCTION cafes_with_due_messages(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cafes_with_due_messages(integer, integer) TO cl_app;
