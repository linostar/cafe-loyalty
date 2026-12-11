-- migration: expand
-- A card that signed up with a number another card here already has (customer_id NULL, AC 5) now remembers the
-- number it asked for: claimed_customer_id. When the number's card is deleted, the oldest card that claims the number
-- takes it over (deleteCard), so the number is not lost for ever. A card has a number or a claim, never both. The
-- claim also keeps the customer row alive (ON DELETE RESTRICT, like customer_id), so the number goes with its last
-- card or claim anywhere. Cards unlinked before this have no claim and stay as they are.
--
-- The previous release (still running during a deploy, and again after a rollback) never sets a claim and never links
-- a waiting card. Its customer delete, when a claim is left, is refused by the foreign key with the same error as for a
-- card, which its existing handler (deleteCard) rolls back to its savepoint. It also returns early when it deletes a
-- card that has only a claim, so a number whose last reference was that claim stays stored, with no card or claim.
-- Runs as cl_owner with search_path = app.

ALTER TABLE cards ADD COLUMN claimed_customer_id uuid;

-- The foreign key and the CHECK are added NOT VALID (no scan of cards, which a foreign key added with the column would
-- do under the heaviest lock; new and changed rows are checked at once) and validated by 0048 under a lock that lets
-- writes through.
ALTER TABLE cards
  ADD CONSTRAINT cards_claimed_customer_fkey FOREIGN KEY (claimed_customer_id) REFERENCES customers (id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE cards
  ADD CONSTRAINT cards_customer_or_claim CHECK (customer_id IS NULL OR claimed_customer_id IS NULL) NOT VALID;

-- Serves "the cards of this café that claim this customer, oldest first" (deleteCard) and the foreign key's check when
-- a customer is deleted. A plain build, which blocks writes to cards while it runs: acceptable, as the table is small
-- today and the column is empty. A busy table builds it as 0021 does (-- transaction: none, CREATE INDEX CONCURRENTLY).
CREATE INDEX cards_claimed_customer_idx ON cards (claimed_customer_id, cafe_id, created_at, id) WHERE claimed_customer_id IS NOT NULL;

-- 0004's table-wide INSERT covers the new column at signup; deleteCard links a waiting card (customer_id, the claim and
-- the dispute mark) by UPDATE. 0006 granted phone_disputed_at already.
GRANT UPDATE (customer_id, claimed_customer_id) ON cards TO cl_app;
