-- migration: expand
-- Validates the foreign key and the CHECK 0047 added NOT VALID: a scan under SHARE UPDATE EXCLUSIVE (and ROW SHARE on
-- customers), which lets the running release keep writing cards, in a transaction of its own.
-- Runs as cl_owner with search_path = app.

ALTER TABLE cards VALIDATE CONSTRAINT cards_claimed_customer_fkey;
ALTER TABLE cards VALIDATE CONSTRAINT cards_customer_or_claim;
