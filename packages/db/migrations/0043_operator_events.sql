-- migration: expand
-- A durable trail of operator account events (sign-in, failed sign-in, sign-out, password change). Operators belong to
-- no café, so the café audit log (audit_log.cafe_id is NOT NULL) cannot hold them, and the server's log rotates by
-- size. `client` is the caller's rate-limit key (an IPv4 address, or an IPv6 /64 network), to answer "from where".
-- Failed sign-ins are recorded for an existing operator only, so the sign-in limits per account bound the rows.
-- Runs as cl_owner with search_path = app. Safe for the running release, which does not know the table.
CREATE TABLE operator_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operator_id uuid NOT NULL REFERENCES operators (id),
  action text NOT NULL CHECK (action IN ('operator.signed_in', 'operator.sign_in_failed', 'operator.signed_out', 'operator.password_changed')),
  client text NOT NULL CHECK (char_length(client) BETWEEN 1 AND 64),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operator_events_operator_time_idx ON operator_events (operator_id, occurred_at DESC);

ALTER TABLE operator_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_events FORCE ROW LEVEL SECURITY;
CREATE POLICY operator_event_own ON operator_events TO cl_app
  USING (operator_id = current_operator_id()) WITH CHECK (operator_id = current_operator_id());

-- Append-only, as the audit log is (migration 0001): the app cannot set id or occurred_at, so it cannot backdate or
-- forge a row, and it can change or delete none.
GRANT SELECT ON operator_events TO cl_app;
GRANT INSERT (operator_id, action, client) ON operator_events TO cl_app;
