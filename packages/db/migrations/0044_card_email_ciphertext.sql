-- migration: expand
-- Customers' recovery emails, encrypted at rest like their phone numbers (release 1 of 3). The card gets the address
-- as AES-256-GCM ciphertext (IV, tag, ciphertext; the server's PHONE_ENCRYPTION_KEYS keyring, bound to the café and the
-- card) with the id of its key. This release writes both the clear `email` and the ciphertext, reads the ciphertext
-- when there is one, and encrypts the addresses stored before it at start-up; `email_lookup` (the HMAC that recovery and
-- the Members search match) is unchanged. A later release stops writing the clear value, and a contract migration
-- then drops the column. Runs as cl_owner with search_path = app.

ALTER TABLE cards
  ADD COLUMN email_ciphertext bytea,
  ADD COLUMN email_key_id text;

-- Set together, and only on a card that has an address. Added NOT VALID (no scan under this lock; new and changed rows
-- are checked at once) and validated by 0045 under a lock that lets writes through.
ALTER TABLE cards
  ADD CONSTRAINT cards_email_ciphertext_pair CHECK ((email_ciphertext IS NULL) = (email_key_id IS NULL) AND (email_ciphertext IS NULL OR email_lookup IS NOT NULL)) NOT VALID;

-- The previous release (still running during a deploy, and again after a rollback) changes a card's address without
-- knowing these columns. An address written without a new ciphertext drops the one it replaced, so a ciphertext never
-- sits beside another address; the card then reads its clear value until the next start-up encrypts it. This release
-- always writes a fresh ciphertext (a random IV) with a changed address, which this leaves alone.
CREATE FUNCTION drop_stale_email_ciphertext() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = app, pg_temp
  AS $$
BEGIN
  IF NEW.email_ciphertext IS NOT DISTINCT FROM OLD.email_ciphertext THEN
    NEW.email_ciphertext := NULL;
    NEW.email_key_id := NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER cards_drop_stale_email_ciphertext BEFORE UPDATE OF email_lookup ON cards
  FOR EACH ROW WHEN (OLD.email_lookup IS DISTINCT FROM NEW.email_lookup)
  EXECUTE FUNCTION drop_stale_email_ciphertext();

-- 0004's table-wide INSERT covers the new columns at signup; the settings page, the undo link and the start-up
-- encryption update them.
GRANT UPDATE (email_ciphertext, email_key_id) ON cards TO cl_app;
REVOKE ALL ON FUNCTION drop_stale_email_ciphertext() FROM PUBLIC;
