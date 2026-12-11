# Push Notifications Page Implementation Plan

> 2026-12-11: the 10:00 to 20:00 window in this plan was removed by the product owner's decision: messages go out at once, at any hour, on the café's date of the send (README, Push notifications).

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The café owner writes one short message on a new dashboard page, the worker puts it on the wallet passes of the customers who accepted offers, and the page lists the past messages with a "Send again" action.

**Architecture:** The server stores each message in `cafe_messages` (one for each café and send day). A worker cron job fans each due message out to `card_messages` (one row for each card), which marks the passes changed; the existing pass delivery does the rest. The Apple pass and the Google object get a field `message` of their own, which notifies only under the one-notification-a-day rule (AC 14), and the campaign and welcome-back jobs get the mirror rule.

**Tech Stack:** TypeScript, pnpm monorepo. PostgreSQL 18 with forced row-level security, Kysely, pg-boss, Fastify 5, zod, React 19 + Vite, Vitest, Playwright.

**Spec:** `docs/design/2026-12-10-push-notifications-design.md`

## Global Constraints

- **No local test runs and no Docker, ever.** The only local verification commands are `pnpm typecheck`, `pnpm lint` and `pnpm check:migrations`. Each task writes its tests, but the tests run only in GitHub CI (Task 9).
- Each task ends with: run the three local commands, expect exit code 0 from each, then commit.
- Commit message style: `type(scope): summary, as reason`. No Jira keys. No attribution lines.
- Migration `0046` is expand-only (first line `-- migration: expand`). Each new tenant table has `ENABLE` + `FORCE ROW LEVEL SECURITY`, the `cafe_isolation` policy for `cl_app`, and the smallest grants to `cl_app` that the code needs. Each new table and column has its entry in `Database`, `TABLE_COLUMNS` and `TENANT_KEY` (`packages/db/src/schema.ts`).
- Every `/api` route declares `config: { access: "owner" }`.
- Every user-visible text is English in the code. Its Arabic is in the page's `AR` map, in `PASS_TEXT.ar` (`packages/db/src/wallet.ts`) or in `API_MESSAGES_AR` (`packages/shared/src/api-messages.ts`). Use "الزبائن" for customers.
- Accessibility: WCAG 2.1 AA. Follow `apps/dashboard/src/campaigns-page.tsx`: a label for each input, `Notice` (`role="status"`) for success, `FormError` (`role="alert"`) for failure, focus on the page heading after a change, `ConfirmButton` for the confirmation step.
- Exact values from the spec:
  - Page path `/notifications`, label `Push notifications`, in the "More" group, owner only.
  - Message text: 1 to 150 characters after trimming.
  - One message for each café for each send day. Send day = today when the café's local time is before 20:00, otherwise tomorrow.
  - Fan-out only from 10:00 to 20:00 café time (`[10, 20)`), in batches of 500, cron every 5 minutes.
  - History: 20 messages to a page.
  - Audit action `notification.sent`.
  - Tables `cafe_messages` and `card_messages`. New column `google_passes.message_notified_at`.
- Do not change the web card page (`/c/...`), `loadCardOffer`, or the type `CardOffer`.
- Do not raise `APPLE_PASS_LAYOUT_VERSION` or `GOOGLE_PASS_LAYOUT_VERSION`: only passes that get a message change, and the trigger marks them.

## Review Focus

1. A message with quotes, a backslash, a line break or `%@` in it: the pass shows it as written and the `pass.strings` file stays valid. Test in Task 3.
2. A message of exactly 150 characters that contains Arabic letters or an emoji: the page counter, the server and the database check agree (the count is the JavaScript string length, which is never smaller than PostgreSQL's `char_length`). Test in Task 6.
3. The owner presses "Send" twice, or two requests arrive together: one message is stored and the second request gets `CONFLICT`. Test in Task 6.
4. A customer turns offers off after the fan-out and on again: the message leaves the pass, then comes back with no notification. Test in Task 2.
5. A café with no card in the audience: the message becomes "sent" with 0 cards reached, and the one-a-day limit still holds. Test in Task 5.

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `packages/db/migrations/0046_cafe_messages.sql` | Create | Tables, trigger, column, owner function, grants |
| `packages/db/src/schema.ts` | Modify | Types and lists for the new tables and column |
| `packages/db/src/messages.ts` | Create | `loadCardMessage`: the message a card's passes show, and if it may notify |
| `packages/db/src/wallet.ts` | Modify | Pass texts, `messageText`, the Google module and `googleCardMessage` |
| `apps/server/src/apple-pass.ts` | Modify | The Apple back field `message` |
| `apps/server/src/passkit-routes.ts`, `apps/server/src/customer-pages.ts` | Modify | Give the message to the pass builders |
| `apps/worker/src/google-passes.ts` | Modify | Give the message to the Google object, and notify |
| `apps/worker/src/messages.ts` | Create | `sendCafeMessages`: the fan-out job |
| `apps/worker/src/offers.ts`, `apps/worker/src/win-back.ts`, `apps/worker/src/jobs.ts` | Modify | Mirror rule; job registration |
| `packages/shared/src/notifications.ts` | Create | zod schemas and constants for the API |
| `apps/server/src/notification-routes.ts` | Create | `GET`/`POST /api/notifications`, `POST /api/notifications/:id/resend` |
| `apps/dashboard/src/notifications-page.tsx` | Create | The page |
| `apps/dashboard/src/App.tsx` | Modify | Navigation and route |
| `e2e/dashboard/notifications.spec.ts` + path lists | Create / Modify | Browser tests |
| `README.md` | Modify | Feature section |

---

### Task 1: Migration 0046 and schema types

**Files:**
- Create: `packages/db/migrations/0046_cafe_messages.sql`
- Modify: `packages/db/src/schema.ts` (table interfaces near `CardLapsesTable`; `GooglePassesTable`; `Database`; `TABLE_COLUMNS`; `TENANT_KEY`)
- Test: `packages/db/src/tenancy.integration.test.ts` (the map of inserters, after `campaign_announcements`)

**Interfaces:**
- Consumes: `touch_offer_passes(uuid[])` (migration 0013), policy `win_back_cafes` on `cafes` (migration 0014; `cl_owner` can already read `cafes`).
- Produces:
  - Table `cafe_messages (id, cafe_id, body, created_by, created_at, send_day, resent_from, finished_at, recipients, notified)`; unique constraint `cafe_messages_send_day_key (cafe_id, send_day)`.
  - Table `card_messages (cafe_id, message_id, card_id, notify, created_at)`; primary key `(message_id, card_id)`.
  - Column `google_passes.message_notified_at timestamptz`.
  - SQL function `app.cafes_with_due_messages(from_hour integer, to_hour integer) RETURNS TABLE (cafe_id uuid, in_hours boolean)`.
  - Kysely types `CafeMessagesTable`, `CardMessagesTable`; keys `cafe_messages`, `card_messages` in `Database`.

- [ ] **Step 1: Write the tenancy test entries**

Add one inserter for `cafe_messages` and one for `card_messages` to the map in `tenancy.integration.test.ts`. Follow the `campaigns` / `campaign_announcements` pair (use `idOf` for the message id as that file does for campaigns). The map is typed by `TableName`, so `pnpm typecheck` fails until both exist.

```ts
cafe_messages: (trx, cafeId) =>
  trx.insertInto("cafe_messages").values({ id: idOf("cafeMessage", cafeId), cafe_id: cafeId, body: "Fake message for the tenancy test.", created_by: idOf("owner", cafeId), send_day: "2026-12-10" }).execute(),
card_messages: (trx, cafeId) =>
  trx.insertInto("card_messages").values({ cafe_id: cafeId, message_id: idOf("cafeMessage", cafeId), card_id: idOf("card", cafeId), notify: true }).execute(),
```

- [ ] **Step 2: Write `0046_cafe_messages.sql`**

Header: `-- migration: expand`, then a comment block in the style of `0013_campaign_announcements.sql` that says what the tables are for, then `-- Runs as cl_owner with search_path = app.`

Decisions the file must hold:

| Object | Definition |
|---|---|
| `cafe_messages.id` | `uuid PRIMARY KEY DEFAULT gen_random_uuid()` |
| `cafe_messages.cafe_id` | `uuid NOT NULL REFERENCES cafes (id)` |
| `cafe_messages.body` | `text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 150)` |
| `cafe_messages.created_by` | `uuid NOT NULL`. No foreign key (as `audit_log.actor_id`): the history must stay when an owner account goes. |
| `cafe_messages.created_at` | `timestamptz NOT NULL DEFAULT now()` |
| `cafe_messages.send_day` | `date NOT NULL` |
| `cafe_messages.resent_from` | `uuid`, with `FOREIGN KEY (cafe_id, resent_from) REFERENCES cafe_messages (cafe_id, id)` |
| `cafe_messages.finished_at`, `recipients`, `notified` | `timestamptz`, `integer`, `integer`, all nullable |
| Constraints on `cafe_messages` | `cafe_messages_cafe_id_id_key UNIQUE (cafe_id, id)`; `cafe_messages_send_day_key UNIQUE (cafe_id, send_day)`; `cafe_messages_finished_check`: all three of `finished_at`, `recipients`, `notified` are null, or none is null and `0 <= notified AND notified <= recipients` |
| `card_messages` columns | `cafe_id uuid NOT NULL`, `message_id uuid NOT NULL`, `card_id uuid NOT NULL`, `notify boolean NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()` |
| Constraints on `card_messages` | `PRIMARY KEY (message_id, card_id)`; `FOREIGN KEY (cafe_id, message_id) REFERENCES cafe_messages (cafe_id, id) ON DELETE CASCADE`; `FOREIGN KEY (cafe_id, card_id) REFERENCES cards (cafe_id, id) ON DELETE CASCADE` |
| Index | `card_messages_card_idx ON card_messages (card_id, created_at DESC)` |
| Trigger | Function `touch_messaged_passes()` and trigger `card_messages_touch_passes AFTER INSERT ON card_messages REFERENCING NEW TABLE AS messaged FOR EACH STATEMENT`, which calls `touch_offer_passes(ARRAY(SELECT card_id FROM messaged))`. Copy `touch_announced_passes` from 0013. |
| Column | `ALTER TABLE google_passes ADD COLUMN message_notified_at timestamptz;` |
| Row-level security | For both tables: `ENABLE`, `FORCE`, and `CREATE POLICY cafe_isolation ... TO cl_app USING (cafe_id = current_cafe_id()) WITH CHECK (cafe_id = current_cafe_id())` |
| Owner policy | `CREATE POLICY messages_due ON cafe_messages FOR SELECT TO cl_owner USING (finished_at IS NULL);` |
| Function | `cafes_with_due_messages(from_hour integer, to_hour integer)`: `LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = app, pg_temp`. It returns one row for each café that has a message with `finished_at IS NULL` and `send_day <= (now() AT TIME ZONE cafes.time_zone)::date`. `in_hours` is computed as in `cafes_for_win_back` (0014). Order by `cafes.created_at, cafes.id`. |
| Grants | `GRANT SELECT, INSERT ON cafe_messages TO cl_app;` `GRANT UPDATE (finished_at, recipients, notified) ON cafe_messages TO cl_app;` `GRANT SELECT, INSERT ON card_messages TO cl_app;` `GRANT UPDATE (message_notified_at) ON google_passes TO cl_app;` `REVOKE ALL ... FROM PUBLIC` on both functions; `GRANT EXECUTE ON FUNCTION cafes_with_due_messages(integer, integer) TO cl_app;` |

- [ ] **Step 3: Add the types to `schema.ts`**

Add `CafeMessagesTable` and `CardMessagesTable` with a one-line doc comment each, in the style of `CampaignAnnouncementsTable`. Insert-only columns use `ColumnType<T, T, never>`. `finished_at`, `recipients` and `notified` use `ColumnType<T | null, never, T>`. `send_day` is `ColumnType<string, string, never>` (select it with `to_char(..., 'YYYY-MM-DD')` where a string is needed). Add `message_notified_at: ColumnType<Date | null, never, Date>` to `GooglePassesTable`. Add both tables to `Database`, `TABLE_COLUMNS` and `TENANT_KEY` (`"cafe_id"`), and the new column to `TABLE_COLUMNS.google_passes`.

- [ ] **Step 4: Verify**

Run: `pnpm typecheck && pnpm lint && pnpm check:migrations`
Expected: each command exits with code 0.

- [ ] **Step 5: Commit**

```bash
git add packages/db/migrations/0046_cafe_messages.sql packages/db/src/schema.ts packages/db/src/tenancy.integration.test.ts
git commit -m "feat(db): add the café message tables, as an owner's message needs one record for each card"
```

---

### Task 2: The message a card's passes show

**Files:**
- Create: `packages/db/src/messages.ts`
- Modify: `packages/db/src/index.ts` (export beside `loadCardOffer`)
- Test: `packages/db/src/messages.integration.test.ts`

**Interfaces:**
- Consumes: tables from Task 1.
- Produces:

```ts
/** The owner's message a card's passes show: the card's newest card_messages row. */
export interface CardMessage {
  messageId: string;
  /** The text as the owner wrote it. */
  body: string;
  /** card_messages.created_at: "the send". */
  sentAt: Date;
  /** The send's date in the café's time zone (YYYY-MM-DD). */
  sentDay: string;
  /** Whether a pass build may notify for it. */
  mayNotify: boolean;
}

/** Inside withCafe for the card's café. Undefined when the card is not opted in to offers or has no message. */
export async function loadCardMessage(trx: Transaction<Database>, cardId: string): Promise<CardMessage | undefined>;
```

- `mayNotify` is true only when all three hold: the row's `notify` is true; the row was created today in the café's time zone; `cards.offers_opt_in_at <= card_messages.created_at`. Use the same SQL expression as `mayNotify` in `packages/db/src/offers.ts`.
- "Newest" is `ORDER BY card_messages.created_at DESC, card_messages.message_id LIMIT 1`.

- [ ] **Step 1: Write the tests**

Set up the database as `packages/db/src/customers.integration.test.ts` does (`createTestDatabase`, an admin `pg.Client`). Insert a café, an opted-in card, messages and rows with the admin client.

```ts
it("shows an opted-in card its newest message, and notifies only on the day it was sent", async () => {
  // two messages; the row of the first is 2 days old, the row of the second is new with notify = true
  expect(await load(cardId)).toMatchObject({ messageId: second, body: "Closed on Friday", mayNotify: true });
  await admin.query("UPDATE app.card_messages SET created_at = created_at - interval '2 days' WHERE message_id = $1", [second]);
  expect(await load(cardId)).toMatchObject({ messageId: second, mayNotify: false });
});

it("does not notify when the row says so", async () => {
  // row with notify = false, created now
  expect((await load(cardId))?.mayNotify).toBe(false);
});

it("shows no message to a card that is not opted in, and no notification after offers are turned off and on again", async () => {
  await admin.query("UPDATE app.cards SET offers_opt_in_at = NULL WHERE id = $1", [cardId]);
  expect(await load(cardId)).toBeUndefined();
  await admin.query("UPDATE app.cards SET offers_opt_in_at = now() WHERE id = $1", [cardId]);
  expect(await load(cardId)).toMatchObject({ body: "Closed on Friday", mayNotify: false });
});

it("gives the send day in the café's time zone, not UTC's", async () => {
  // café in Etc/GMT-14, row created_at = '2026-12-10T12:00:00Z'
  expect((await load(cardId))?.sentDay).toBe("2026-12-11");
});
```

- [ ] **Step 2: Implement `loadCardMessage` in `packages/db/src/messages.ts`**

One query for the card's `offers_opt_in_at`, one query that joins `card_messages`, `cafe_messages` and `cafes`.

- [ ] **Step 3: Export `loadCardMessage` and `type CardMessage` from `packages/db/src/index.ts`**

- [ ] **Step 4: Verify**

Run: `pnpm typecheck && pnpm lint && pnpm check:migrations`
Expected: each command exits with code 0.

- [ ] **Step 5: Commit**

```bash
git add packages/db/src/messages.ts packages/db/src/messages.integration.test.ts packages/db/src/index.ts
git commit -m "feat(db): load the message a card's passes show, as both wallets must apply one notify rule"
```

---

### Task 3: Pass texts and the Apple pass field

**Files:**
- Modify: `packages/db/src/wallet.ts` (`PASS_TEXT`, new `messageText`), `packages/db/src/index.ts`
- Modify: `apps/server/src/apple-pass.ts` (`ApplePassContent`, `passStrings`, `buildApplePass`)
- Modify: `apps/server/src/passkit-routes.ts` (the `GET /v1/passes/...` handler), `apps/server/src/customer-pages.ts` (the Apple pass download, near line 604; not `cardPage`)
- Test: `packages/db/src/wallet.test.ts`, `apps/server/src/apple-pass.test.ts`, `apps/server/src/apple-passes.integration.test.ts`

**Interfaces:**
- Consumes: `CardMessage`, `loadCardMessage` (Task 2).
- Produces:
  - `PASS_TEXT` keys (Arabic to be read by the owner of the product):

    | Key | English | Arabic |
    |---|---|---|
    | `passMessageLabel` | `Message from the café` | `رسالة من المقهى` |
    | `passMessageChange` | `%@` | `%@` |
    | `passMessageNew` | `New message` | `رسالة جديدة` |

  - `export function messageText(lang: "ar" | "en", message: CardMessage): string` in `wallet.ts`. It returns `` `${date} · ${message.body}` ``. `date` is `message.sentDay` formatted as the win-back date in `offerText` (`{ day: "numeric", month: "long", timeZone: "UTC" }`, locale with `-u-nu-latn`). Example: `10 December · Closed on Friday`.
  - `ApplePassContent.message: CardMessage | undefined` (required property).

- Apple field rules:
  - Back field `{ key: "message", label: "message_label", value: "message_value" }`, directly after the `stamps` back field (first when there is no `stamps` field).
  - `changeMessage: "message_change"` is on the field only when `message.mayNotify` is true.
  - No field when `content.message` is undefined or the pass is voided (`content.qr === null`).
  - Strings: `message_label` = `t(lang, "passMessageLabel")`, `message_value` = `messageText(lang, message)`, `message_change` = `t(lang, "passMessageChange")`. They pass through `stringsValue` as all strings do.

- [ ] **Step 1: Write the unit tests**

In `wallet.test.ts`:

```ts
const MESSAGE = { messageId: "7a1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f77", body: "Closed on Friday", sentAt: new Date("2026-12-10T09:00:00Z"), sentDay: "2026-12-10", mayNotify: true };

it("writes a message as its send date and its text, in each language", () => {
  expect(messageText("en", MESSAGE)).toBe("10 December · Closed on Friday");
  expect(messageText("ar", MESSAGE)).toBe("10 ديسمبر · Closed on Friday");
});
```

(If CI shows another Arabic month name for `ar-LB`, correct the expected string to the one `Intl` gives; do not change the locale.)

In `apple-pass.test.ts`, add `message: undefined` to `content`, then:

```ts
it("shows the café's message on the back, notifying only when the message may notify", async () => {
  const { json, text } = open(await buildApplePass(apple, "https://card.example.test", { ...content, message }));
  expect(json).toMatchObject({ storeCard: { backFields: [{ key: "stamps" }, { key: "message", label: "message_label", value: "message_value", changeMessage: "message_change" }, { key: "about" }] } });
  expect(text("en.lproj/pass.strings")).toContain('"message_value" = "10 December · Closed on Friday";');
  expect(text("en.lproj/pass.strings")).toContain('"message_change" = "%@";');
  expect(text("ar.lproj/pass.strings")).toContain('"message_label" = "رسالة من المقهى";');
  const silent = open(await buildApplePass(apple, "https://card.example.test", { ...content, message: { ...message, mayNotify: false } })).json;
  expect(JSON.stringify(silent)).not.toContain("changeMessage");
});

it("shows no message field without a message or on a voided pass, and keeps the offer field's own change message", async () => {
  const none = open(await buildApplePass(apple, "https://card.example.test", content));
  expect(none.text("en.lproj/pass.strings")).not.toContain("message_");
  const voided = open(await buildApplePass(apple, "https://card.example.test", { ...content, qr: null, message })).json;
  expect(voided).toMatchObject({ storeCard: { backFields: [{ key: "about" }] } });
  const both = open(await buildApplePass(apple, "https://card.example.test", { ...content, offers: { optedIn: true, offer: { ...offer, mayNotify: false } }, message })).json;
  expect(both).toMatchObject({ storeCard: { auxiliaryFields: [{ key: "offer" }], backFields: [{ key: "stamps" }, { key: "message", changeMessage: "message_change" }, { key: "offer_details" }, { key: "about" }] } });
});

it("writes a message with quotes, a backslash, a line break and %@ as the owner wrote it (Review Focus 1)", async () => {
  const body = 'Try "Nour\\Blend"\n50%@ off';
  const { text } = open(await buildApplePass(apple, "https://card.example.test", { ...content, message: { ...message, body } }));
  expect(text("en.lproj/pass.strings")).toContain('"message_value" = "10 December · Try \\"Nour\\\\Blend\\"\\n50%@ off";');
});
```

- [ ] **Step 2: Write the integration test**

In `apple-passes.integration.test.ts`, beside the campaign announcement test (near line 334), with the same helpers:

```ts
it("serves a pass with the card's newest message, which notifies on its day only, and without it once offers are off", async () => {
  // admin: INSERT INTO app.cafe_messages (...) and app.card_messages (..., notify) VALUES (..., true)
  // fetch the pass through /passkit/v1/passes/...: back field "message" with changeMessage
  // admin: UPDATE app.card_messages SET created_at = created_at - interval '2 days'; touch the pass; fetch: field without changeMessage
  // admin: UPDATE app.cards SET offers_opt_in_at = NULL; fetch: no "message" field
});
```

Write the three checks with the file's own `open`/fetch helpers, as the test near line 334 does for the offer field.

- [ ] **Step 3: Add the three `PASS_TEXT` keys and `messageText` to `wallet.ts`; export `messageText` from `index.ts`**

- [ ] **Step 4: Add the field to `apple-pass.ts`**

Add `message` to `ApplePassContent`, the three strings to `passStrings`, and the back field to `buildApplePass`, under the rules in the Interfaces block. Update the doc comment of `buildApplePass`: two fields can have a `changeMessage` now.

- [ ] **Step 5: Pass `message` from the two callers**

In `passkit-routes.ts` and in the Apple download of `customer-pages.ts`, read `message: await loadCardMessage(trx, cardId)` in the same `withCafe` transaction as `loadCardOffer`, and give `buildApplePass` `message: current ? found.message : undefined` (the download is always current).

- [ ] **Step 6: Verify**

Run: `pnpm typecheck && pnpm lint && pnpm check:migrations`
Expected: each command exits with code 0.

- [ ] **Step 7: Commit**

```bash
git add packages/db/src/wallet.ts packages/db/src/wallet.test.ts packages/db/src/index.ts apps/server/src/apple-pass.ts apps/server/src/apple-pass.test.ts apps/server/src/apple-passes.integration.test.ts apps/server/src/passkit-routes.ts apps/server/src/customer-pages.ts
git commit -m "feat(server): show the café's message on the Apple pass in a field of its own, as news must not show under the Offer label"
```

---

### Task 4: The Google object and its notifying message

**Files:**
- Modify: `packages/db/src/wallet.ts` (`GooglePassContent`, `googleLoyaltyObject`, new `googleCardMessage`), `packages/db/src/index.ts`
- Modify: `apps/worker/src/google-passes.ts` (`writeGooglePass`)
- Modify: `apps/server/src/customer-pages.ts` (the `googleSaveUrl` call, near line 660: add `message: undefined`, as `offer: undefined` there)
- Test: `packages/db/src/wallet.test.ts`, `apps/worker/src/google-wallet.test.ts` (add `message: undefined` to `OBJECT`), `apps/worker/src/jobs.integration.test.ts`

**Interfaces:**
- Consumes: `CardMessage`, `loadCardMessage` (Task 2); `messageText`, `PASS_TEXT.passMessageLabel`, `PASS_TEXT.passMessageNew` (Task 3); `google_passes.message_notified_at` (Task 1).
- Produces:
  - `GooglePassContent.message: CardMessage | undefined` (required property).
  - `export function googleCardMessage(message: CardMessage): GoogleOfferMessage` in `wallet.ts`: `id` is `` `message-${message.messageId}` ``, header is `passMessageNew` (localised), body is `message.body` in both languages, `messageType` is `"TEXT_AND_NOTIFY"`.
- No change to `apps/worker/src/google-wallet.ts`: `GoogleWallet.save` already takes one optional message and adds it with `addMessage`.

- Rules:
  - `googleLoyaltyObject` adds `textModule("message", passText("passMessageLabel"), localized(messageText("en", m), messageText("ar", m)))` directly after the `offer` module (first when there is no offer). An INACTIVE object has none.
  - `writeGooglePass` loads the message in its first `withCafe` transaction and uses it only when the pass is current (`pass.epoch === pass.card_epoch`).
  - `notifyMessage` is true when all hold: the offer does not notify in this write; `message.mayNotify`; `!found.appleOnDevice`; `pass.created_at < message.sentAt`; `pass.message_notified_at === null || pass.message_notified_at < message.sentAt`.
  - When `notifyMessage` is true, set `message_notified_at = now()` in a transaction of its own **before** `wallet.save`, then give `wallet.save` `googleCardMessage(message)`. `offer_notified_at` is not touched.
  - When the write fails after that, log a warning as the offer branch does: `"google message notification may not have been sent: the write failed"` with `{ message: message.messageId }`.
  - The log line `"google pass written"` keeps `notified` (true when the offer or the message notified).

- [ ] **Step 1: Write the unit tests** (`wallet.test.ts`; `MESSAGE` from Task 3; add `message: undefined` to `CONTENT`)

```ts
it("shows the café's message in a text module of its own, after the offer, and not on an INACTIVE object", () => {
  const object = googleLoyaltyObject(ISSUER, { ...CONTENT, offer: OFFER, message: MESSAGE }, PUBLIC_URL);
  expect(object.textModulesData.map((module) => module.id)).toEqual(["offer", "message", "reward", "about"]);
  expect(object.textModulesData[1]).toMatchObject({ header: "Message from the café", body: "10 December · Closed on Friday" });
  expect(JSON.stringify(googleLoyaltyObject(ISSUER, { ...CONTENT, qr: null, message: MESSAGE }, PUBLIC_URL))).not.toContain("Closed on Friday");
});

it("announces a message with one notifying Google message, named by the message's id", () => {
  expect(googleCardMessage(MESSAGE)).toMatchObject({ id: `message-${MESSAGE.messageId}`, header: "New message", body: "Closed on Friday", messageType: "TEXT_AND_NOTIFY" });
  expect(googleCardMessage(MESSAGE).id).toMatch(/^[A-Za-z0-9._-]+$/);
});
```

- [ ] **Step 2: Write the integration tests** (`jobs.integration.test.ts`, beside "shows an offer silently on a Google pass saved after it was announced")

Use `googlePass()`, `FakeGoogleWallet`, `writeGooglePass` and `admin` as the neighbouring tests do. Opt the card in, set `google_passes.created_at` one hour back, insert a `cafe_messages` row and a `card_messages` row (`notify = true`).

```ts
it("notifies a Google pass once for a message, also when the job runs again", async () => {
  await write();
  expect(wallet.saved.at(-1)?.message).toMatchObject({ id: `message-${messageId}`, messageType: "TEXT_AND_NOTIFY" });
  expect(wallet.saved.at(-1)?.object.textModulesData.some((module) => module.id === "message")).toBe(true);
  await write();
  expect(wallet.saved.at(-1)?.message).toBeUndefined();
});

it("shows a message silently on a Google pass when the row does not notify, when the pass was saved after it, or when the Apple pass is on a device", async () => {
  // three passes, one for each case: each write has the "message" module and message === undefined
});

it("marks the pass as told before the write, so a failed write is not notified again on the retry", async () => {
  wallet.answer = new DeliveryError("fake failure", "google_500");
  await expect(write()).rejects.toThrow();
  wallet.answer = "updated";
  await write();
  expect(wallet.saved.at(-1)?.message).toBeUndefined();
});
```

- [ ] **Step 3: Implement `googleCardMessage` and the module in `wallet.ts`; export from `index.ts`**

- [ ] **Step 4: Change `writeGooglePass`** under the rules in the Interfaces block. Add `"google_passes.message_notified_at"` to the select. Update its doc comment.

- [ ] **Step 5: Add `message: undefined` to the `googleSaveUrl` call in `customer-pages.ts`**

- [ ] **Step 6: Verify**

Run: `pnpm typecheck && pnpm lint && pnpm check:migrations`
Expected: each command exits with code 0.

- [ ] **Step 7: Commit**

```bash
git add packages/db/src/wallet.ts packages/db/src/wallet.test.ts packages/db/src/index.ts apps/worker/src/google-passes.ts apps/worker/src/google-wallet.test.ts apps/worker/src/jobs.integration.test.ts apps/server/src/customer-pages.ts
git commit -m "feat(worker): show the café's message on the Google pass and notify once for it, as Google notifies only through a message"
```

---

### Task 5: The fan-out job and the mirror rule

**Files:**
- Create: `apps/worker/src/messages.ts`
- Modify: `apps/worker/src/jobs.ts` (registration after the win-back job; the doc comment of `jobQueueTask`)
- Modify: `apps/worker/src/offers.ts` (`announceCampaigns`), `apps/worker/src/win-back.ts` (`giveOffers`)
- Modify: `packages/db/src/job-queue.ts` (the doc comment of `queueChangedPasses` only: name the `card_messages` trigger, migration 0046)
- Test: `apps/worker/src/jobs.integration.test.ts`

**Interfaces:**
- Consumes: tables and `app.cafes_with_due_messages` (Task 1); `queueChangedPasses`, `withCafe`.
- Produces (`apps/worker/src/messages.ts`):

```ts
export const MESSAGES_QUEUE = "send-cafe-messages";
/** Every 5 minutes, off the campaign announcer's minutes. */
export const MESSAGES_CRON = "2-57/5 * * * *";
export const MESSAGES_FROM_HOUR = 10;
export const MESSAGES_TO_HOUR = 20;
export const MESSAGES_BATCH = 500;

export async function sendCafeMessages(boss: PgBoss, db: Kysely<Database>, logger: Logger): Promise<{ cafes: number; messages: number; cards: number }>;
```

`messages` counts the messages finished in this run; `cards` counts the `card_messages` rows inserted.

- The algorithm (the signature and the tests do not fix it):
  1. Read `SELECT cafe_id, in_hours FROM app.cafes_with_due_messages($1, $2)` with `boss.getDb().executeSql`, as `runWinBack` does. Skip a café that is not in hours.
  2. For each café, repeat one `withCafe` transaction for each batch:
     1. Lock the café row with `forNoKeyUpdate()`. In the same statement read `in_hours` (`[10, 20)` in `cafes.time_zone`) and the café's local date. Stop this café when `in_hours` is false: 20:00 cut the fan-out off, and the run at 10:00 continues it.
     2. Take the unfinished message with the smallest `send_day` that is not after the local date. Stop this café when there is none.
     3. Insert into `card_messages` one row for each card with `offers_opt_in_at IS NOT NULL` that has no row for this message, `ORDER BY cards.id LIMIT 500`, `RETURNING card_id`. The `notify` value is the SQL below.
     4. Call `queueChangedPasses(boss, trx, cafeId, insertedCardIds)`.
     5. When fewer than 500 rows were inserted, finish the message in this transaction: set `finished_at = now()`, `recipients`, `notified`. Then go to the next batch (the café can have a second due message).
  3. One café's failure does not stop the others. Collect the errors, log each with `"café message send failed"`, and throw an `AggregateError` at the end, as `announceCampaigns` does. Log `"café message sent"` with `{ cafeId, messageId, cards, finished }` for each batch.

- The `notify` value of a new row, with `day_start = date_trunc('day', now() AT TIME ZONE cafes.time_zone) AT TIME ZONE cafes.time_zone`:

```sql
NOT EXISTS (SELECT 1 FROM campaign_announcements a WHERE a.card_id = cards.id AND a.announced_at >= day_start)
AND NOT EXISTS (SELECT 1 FROM card_lapses l WHERE l.card_id = cards.id AND l.offered_at >= day_start)
AND NOT EXISTS (SELECT 1 FROM card_messages m WHERE m.card_id = cards.id AND m.notify AND m.created_at >= day_start)
```

- The stored counts, read when the message is finished:
  - `recipients`: the message's `card_messages` rows whose card has a Google pass of the card's current epoch, or an Apple pass of the current epoch with at least one row in `apple_pass_registrations`.
  - `notified`: those of `recipients` with `notify = true`.
- The mirror rule: `announceCampaigns` and `giveOffers` each get one more `NOT EXISTS`: no `card_messages` row of the card with `notify = true` and `created_at >= day_start`. In `announceCampaigns` add it as a third `.where(...not(exists(...)))` block; in `giveOffers` add it beside the `campaign_announcements` condition. Update both doc comments to name the owner's messages.

- [ ] **Step 1: Write the integration tests** (`jobs.integration.test.ts`, a new `describe("café messages")`)

Use the file's helpers: `cafeAtHour(hour, null)` for a café whose local time is that hour, `offerCard(cafeId, { optedIn, passes, onDevice })`, `cafeAtDaytime()`, `campaign(...)`, `announcements(cafeId)`, `jobQueue()`. Add one helper:

```ts
/** A waiting message whose send day is the café's today plus `days`. */
async function cafeMessage(cafeId: string, body: string, days = 0): Promise<string>;
// INSERT INTO app.cafe_messages (cafe_id, body, created_by, send_day)
// SELECT $1, $2, gen_random_uuid(), (now() AT TIME ZONE time_zone)::date + $3 FROM app.cafes WHERE id = $1 RETURNING id
```

```ts
it("sends a due message once to each opted-in card, stores the counts and queues the passes", async () => {
  // café at 12:00; cards: a (passes on a device), b (opted in, no pass), c (not opted in)
  expect(await sendCafeMessages(boss, db.app.db, logger)).toMatchObject({ messages: 1, cards: 2 });
  expect(await rowsOf(messageId)).toEqual([{ card_id: a.cardId, notify: true }, { card_id: b.cardId, notify: true }]);   // ordered by card
  expect(await messageRow(messageId)).toMatchObject({ recipients: 1, notified: 1 });
  expect((await messageRow(messageId)).finished_at).not.toBeNull();
  // a second run changes nothing (anti-goal: no second notification for one send)
  expect(await sendCafeMessages(boss, db.app.db, logger)).toMatchObject({ messages: 0, cards: 0 });
  expect((await rowsOf(messageId)).length).toBe(2);
  // the pass of card a was marked changed and has a waiting job (as the campaign test at "announces each open campaign" checks)
});

it("waits outside 10:00 to 20:00 café time and for a send day that has not come", async () => {
  const night = await cafeAtHour(21, null);       // message due today: no rows
  const early = await cafeAtHour(9, null);        // message due today: no rows
  const day = await cafeAtHour(12, null);         // message with send day tomorrow: no rows
  await sendCafeMessages(boss, db.app.db, logger);
  for (const id of [nightMessage, earlyMessage, tomorrowMessage]) {
    expect(await rowsOf(id)).toEqual([]);
    expect((await messageRow(id)).finished_at).toBeNull();
  }
});

it("does not notify a card that was told of a campaign or given a welcome-back offer today (AC 14)", async () => {
  // card x: campaign_announcements row now; card y: card_lapses row offered_at now; card z: none
  expect(await rowsOf(messageId)).toEqual(expect.arrayContaining([{ card_id: x.cardId, notify: false }, { card_id: y.cardId, notify: false }, { card_id: z.cardId, notify: true }]));
});

it("keeps campaigns and welcome-back offers from a card that got a notifying message today, until the next day (AC 14)", async () => {
  // after sendCafeMessages: announceCampaigns gives card z no announcement; runWinBack gives lapsed card z no offer
  expect(await announcements(cafeId)).toEqual([]);
  await admin.query("UPDATE app.card_messages SET created_at = created_at - interval '2 days' WHERE cafe_id = $1", [cafeId]);
  await announceCampaigns(boss, db.app.db, logger);
  expect(await announcements(cafeId)).toEqual([`${z.cardId} ${campaignId}`]);
});

it("finishes a message for a café with no card in the audience, with 0 cards reached (Review Focus 5)", async () => {
  expect(await messageRow(messageId)).toMatchObject({ recipients: 0, notified: 0 });
});

it("takes more than one batch in one run", async () => {
  // 501 opted-in cards inserted with generate_series (as replica, as the file's bulk helpers do)
  expect(await sendCafeMessages(boss, db.app.db, logger)).toMatchObject({ messages: 1, cards: 501 });
});

it("keeps the stored counts when a card is deleted later, and deletes the card's rows", async () => {
  await admin.query("DELETE FROM app.cards WHERE id = $1", [a.cardId]);
  expect(await rowsOf(messageId)).toEqual([{ card_id: b.cardId, notify: true }]);
  expect(await messageRow(messageId)).toMatchObject({ recipients: 1, notified: 1 });
});

it("sends the other cafés' messages when one café fails, then fails the run for a retry", async () => {
  // as "announces the other cafés when one café's announcement fails": a BEFORE INSERT trigger on app.card_messages that raises for one café
});
```

- [ ] **Step 2: Implement `apps/worker/src/messages.ts`** as the Interfaces block says. Mark the fixed batch with a `ponytail:` comment as `ANNOUNCE_BATCH` does.

- [ ] **Step 3: Add the mirror rule to `announceCampaigns` and `giveOffers`**

- [ ] **Step 4: Register the job in `jobs.ts`**

After the win-back block: `createQueue(MESSAGES_QUEUE)`, `schedule(MESSAGES_QUEUE, MESSAGES_CRON)`, `work(MESSAGES_QUEUE, logged(MESSAGES_QUEUE, logger, (_job, log) => sendCafeMessages(boss, db, log)))`. Add the job to the doc comment of `jobQueueTask`. If `apps/worker/src/jobs.test.ts` or `jobs.integration.test.ts` lists the queues or schedules, add `MESSAGES_QUEUE` there.

- [ ] **Step 5: Verify**

Run: `pnpm typecheck && pnpm lint && pnpm check:migrations`
Expected: each command exits with code 0.

- [ ] **Step 6: Commit**

```bash
git add apps/worker/src/messages.ts apps/worker/src/jobs.ts apps/worker/src/offers.ts apps/worker/src/win-back.ts apps/worker/src/jobs.integration.test.ts apps/worker/src/jobs.test.ts packages/db/src/job-queue.ts
git commit -m "feat(worker): fan a café's message out to the cards that accepted offers, as a card must get at most one notification a day"
```

---

### Task 6: Shared schemas and the server routes

**Files:**
- Create: `packages/shared/src/notifications.ts`, `packages/shared/src/notifications.test.ts`
- Modify: `packages/shared/src/index.ts`, `packages/shared/src/api-messages.ts`
- Create: `apps/server/src/notification-routes.ts`, `apps/server/src/notifications.integration.test.ts`
- Modify: `apps/server/src/api.ts` (register after `campaignRoutes`)

**Interfaces:**
- Consumes: tables from Task 1; `ownerOf`, `audit`, `parseInput`, `withCafe`, `ApiError`.
- Produces (`packages/shared/src/notifications.ts`, all exported from `index.ts`):

```ts
export const NOTIFICATION_MAX_LENGTH = 150;
export const NOTIFICATIONS_PAGE_SIZE = 20;

export const notificationCreateSchema = z.object({
  text: z.string().trim().min(1, apiText("Write the message.")).max(NOTIFICATION_MAX_LENGTH, apiText("Use at most 150 characters.")),
});
export const notificationsQuerySchema = z.object({
  page: z.coerce.number().int(apiText("Use a page number from the list.")).min(1, apiText("Use a page number from the list.")).max(100_000, apiText("Use a page number from the list.")).default(1),
});
export const notificationSchema = z.object({
  id: z.uuid(),
  text: z.string(),
  /** waiting: no card has it yet. sending: some cards have it. sent: finished. */
  state: z.enum(["waiting", "sending", "sent"]),
  /** The café-local day it goes out (YYYY-MM-DD). */
  sendDay: z.iso.date(),
  /** The time of its first card_messages row (finished_at when no row is left); null while waiting. */
  sentAt: z.iso.datetime({ offset: false }).nullable(),
  /** Null until sent. */
  recipients: z.int().min(0).nullable(),
  notified: z.int().min(0).nullable(),
});
export const notificationsPageSchema = z.object({
  items: z.array(notificationSchema),
  total: z.int().min(0),
  page: z.int().min(1),
  pageSize: z.int().min(1),
  /** Cards opted in to offers now. */
  audience: z.int().min(0),
  timeZone: z.string(),
  /** Why the owner cannot send now. */
  blocked: z.enum(["none", "sent_for_day", "suspended"]),
  /** When blocked is "sent_for_day": 20:00 café time on the taken send day, when the next send day opens. Otherwise null. */
  nextSendAt: z.iso.datetime({ offset: false }).nullable(),
});
export type NotificationCreate = z.output<typeof notificationCreateSchema>;
export type Notification = z.output<typeof notificationSchema>;
export type NotificationsPage = z.output<typeof notificationsPageSchema>;
```

- Produces (`apps/server/src/notification-routes.ts`):

```ts
export interface NotificationRoutesOptions { db: Kysely<Database> }
export function notificationRoutes(app: FastifyInstance, options: NotificationRoutesOptions, done: (error?: Error) => void): void;
```

| Route | Body / query | Answer |
|---|---|---|
| `GET /api/notifications` | `?page=` (`notificationsQuerySchema`) | 200, `NotificationsPage` |
| `POST /api/notifications` | `notificationCreateSchema` | 201, `NotificationsPage` (page 1) |
| `POST /api/notifications/:id/resend` | `{}`; `:id` is a uuid | 201, `NotificationsPage` (page 1) |

- Rules for both `POST` routes, in one `withCafe` transaction:
  1. Lock the café row with `forUpdate()` and read `plan`, and in the same statement the send day: `CASE WHEN extract(hour FROM now() AT TIME ZONE time_zone) < 20 THEN (now() AT TIME ZONE time_zone)::date ELSE (now() AT TIME ZONE time_zone)::date + 1 END`.
  2. `plan = 'suspended'` → `ApiError("CONFLICT", apiText("Your café's plan is suspended. You cannot send messages."))`.
  3. A message of this café with this `send_day` exists → `ApiError("CONFLICT", apiText("You already sent a message for that day. You can send one message a day."))`. The lock makes this check safe; the unique key `cafe_messages_send_day_key` stays as the guard in the database.
  4. Resend only: read the body of message `:id`; not found → `ApiError("NOT_FOUND", apiText("This message is not in the list. Reload the page."))`. The new row has `resent_from = :id` and the same body.
  5. Insert the row with `created_by = owner.ownerId`.
  6. `audit(trx, { cafeId, actorType: "owner", actorId: owner.ownerId, action: "notification.sent", entityType: "cafe_message", entityId: <new id>, changes: { sendDay } })`; a resend has `changes: { sendDay, resentFrom: <source id> }`. Never the text.
  7. Log `"notification saved"` with `{ cafeId }` (not the text).
- The list: newest first (`ORDER BY created_at DESC, id`), 20 to a page. `state` is `sent` when `finished_at` is set, `sending` when unfinished with at least one `card_messages` row, otherwise `waiting`. `blocked` and `nextSendAt` come from the same send-day rule as step 1; `nextSendAt` is `(send_day + time '20:00') AT TIME ZONE time_zone`. `suspended` wins over `sent_for_day`.
- The `:id` parameter schema message: `apiText("Use a message from the list.")`.

- New `API_MESSAGES_AR` entries, under a comment `// Push notifications.` (Arabic to be read by the owner of the product):

| English | Arabic |
|---|---|
| `Write the message.` | `اكتب الرسالة.` |
| `Use at most 150 characters.` | `استخدم 150 حرفاً كحد أقصى.` |
| `You already sent a message for that day. You can send one message a day.` | `سبق أن أرسلت رسالة لذلك اليوم. يمكنك إرسال رسالة واحدة في اليوم.` |
| `Your café's plan is suspended. You cannot send messages.` | `خطة مقهاك موقوفة. لا يمكنك إرسال الرسائل.` |
| `This message is not in the list. Reload the page.` | `هذه الرسالة ليست في القائمة. أعد تحميل الصفحة.` |
| `Use a message from the list.` | `استخدم رسالة من القائمة.` |

- [ ] **Step 1: Write the schema unit tests** (`notifications.test.ts`)

```ts
it("takes 1 to 150 characters after trimming", () => {
  expect(notificationCreateSchema.parse({ text: "  Closed on Friday  " })).toEqual({ text: "Closed on Friday" });
  expect(notificationCreateSchema.safeParse({ text: "   " }).success).toBe(false);
  expect(notificationCreateSchema.safeParse({ text: "a".repeat(150) }).success).toBe(true);
  expect(notificationCreateSchema.safeParse({ text: "a".repeat(151) }).success).toBe(false);
});

it("counts Arabic letters as one and an emoji as its JavaScript length, never less than the database counts (Review Focus 2)", () => {
  expect(notificationCreateSchema.safeParse({ text: "ق".repeat(150) }).success).toBe(true);
  expect(notificationCreateSchema.safeParse({ text: "☕".repeat(150) }).success).toBe(true);
  expect(notificationCreateSchema.safeParse({ text: "😀".repeat(75) }).success).toBe(true);
  expect(notificationCreateSchema.safeParse({ text: "😀".repeat(76) }).success).toBe(false);
});
```

- [ ] **Step 2: Write the route integration tests** (`notifications.integration.test.ts`)

Use `useApiHarness()`, `signUp` and `withCookie` as `apps/server/src/results.integration.test.ts` does. To place the café's local time, set its time zone with the admin client:

```ts
/** A fixed-offset zone in which the local hour is `hour` now (POSIX signs: Etc/GMT-3 is UTC+3). */
const zoneAtHour = (hour: number): string => {
  const offset = ((hour - new Date().getUTCHours() + 36) % 24) - 12;
  return offset === 0 ? "UTC" : offset > 0 ? `Etc/GMT-${String(offset)}` : `Etc/GMT+${String(-offset)}`;
};
```

```ts
it("stores a message for today before 20:00 café time, lists it as waiting and audits it without the text", async () => {
  // café at 12:00
  const response = await post("/api/notifications", { text: "  Closed on Friday  " });
  expect(response.statusCode).toBe(201);
  expect(response.json()).toMatchObject({ items: [{ text: "Closed on Friday", state: "waiting", sentAt: null, recipients: null, notified: null }], total: 1, page: 1, pageSize: 20, blocked: "sent_for_day" });
  // send_day in the database = the café's local date
  // audit_log: action "notification.sent", entity_id = the message id, changes has sendDay and no key that holds the text
  expect(JSON.stringify(auditRow.changes)).not.toContain("Closed on Friday");
});

it("stores a message for tomorrow from 20:00 café time, so one more can follow a message sent earlier today", async () => {
  // café at 12:00: first POST is 201. Move the café to 21:00 on the same local date is not possible with a zone change alone,
  // so: backdate the first row instead (UPDATE app.cafe_messages SET send_day = send_day - 1), set the zone to 21:00, POST again:
  // 201, and the new row's send_day = local date + 1. A third POST is 409.
});

it("refuses a second message for the same send day with CONFLICT, also when two arrive together (Review Focus 3)", async () => {
  const [first, second] = await Promise.all([post("/api/notifications", { text: "One" }), post("/api/notifications", { text: "Two" })]);
  expect([first.statusCode, second.statusCode].sort()).toEqual([201, 409]);
  expect((first.statusCode === 409 ? first : second).json()).toMatchObject({ code: "CONFLICT", message: "You already sent a message for that day. You can send one message a day." });
  // one row in app.cafe_messages
});

it("refuses a suspended café with CONFLICT and says so in the list", async () => {
  // UPDATE app.cafes SET plan = 'suspended'
  expect(response.json()).toMatchObject({ code: "CONFLICT", message: "Your café's plan is suspended. You cannot send messages." });
  expect((await get("/api/notifications")).json()).toMatchObject({ blocked: "suspended", nextSendAt: null });
});

it("refuses an empty text and one over 150 characters with VALIDATION_FAILED", async () => {});

it("sends a past message again as a new message that names its source", async () => {
  // backdate the source's send_day by 1 day, then POST /api/notifications/:id/resend with {}
  expect(response.statusCode).toBe(201);
  expect(response.json().items[0]).toMatchObject({ text: "Closed on Friday", state: "waiting" });
  // the new row: resent_from = source id; audit changes.resentFrom = source id
  // an unknown id, and another café's message id, answer 404 NOT_FOUND
});

it("lists 20 messages to a page, newest first, with the state, the send time and the counts of each", async () => {
  // admin: 21 rows; one finished (finished_at, recipients 7, notified 5) with a card_messages row; one unfinished with a row
  expect(page1.items).toHaveLength(20);
  expect(page2).toMatchObject({ total: 21, page: 2, items: [{ /* the oldest */ }] });
  // the finished one: state "sent", recipients 7, notified 5, sentAt = its card_messages row's created_at
  // the unfinished one with a row: state "sending"
});

it("tells when the next message can be sent: 20:00 café time on the taken send day", async () => {
  // café at 12:00, one message today: nextSendAt = today 20:00 in the café's zone, as an ISO string
});

it("counts the audience as the cards opted in to offers", async () => {
  // issueCard twice, opt one in: audience 1
});

it("is for the owner only: no session is refused, and a device token is refused", async () => {
  // 401 UNAUTHENTICATED without a cookie, for all three routes
});
```

- [ ] **Step 3: Implement `packages/shared/src/notifications.ts`, export it, and add the six messages to `api-messages.ts`**

- [ ] **Step 4: Implement `apps/server/src/notification-routes.ts`** under the rules in the Interfaces block. One internal function builds the `NotificationsPage` for a page number; all three routes use it.

- [ ] **Step 5: Register in `api.ts`**: `void app.register(notificationRoutes, { db: options.db });` after `campaignRoutes`.

- [ ] **Step 6: Verify**

Run: `pnpm typecheck && pnpm lint && pnpm check:migrations`
Expected: each command exits with code 0.

- [ ] **Step 7: Commit**

```bash
git add packages/shared/src/notifications.ts packages/shared/src/notifications.test.ts packages/shared/src/index.ts packages/shared/src/api-messages.ts apps/server/src/notification-routes.ts apps/server/src/notifications.integration.test.ts apps/server/src/api.ts
git commit -m "feat(server): add the notification routes with one message for each send day, as the limit must hold across restarts"
```

---

### Task 7: The dashboard page and navigation

**Files:**
- Create: `apps/dashboard/src/notifications-page.tsx`, `apps/dashboard/src/notifications-page.test.tsx`
- Modify: `apps/dashboard/src/App.tsx` (`AR`, `MORE_PAGES`, `OWNER_PAGES`, the `switch` in the signed-in branch)
- Modify: `apps/dashboard/src/styles.css` only if the table needs a rule the members table does not give

**Interfaces:**
- Consumes: `notificationsPageSchema`, `notificationCreateSchema`, `NOTIFICATION_MAX_LENGTH`, `type Notification` (Task 6); `apiRequest`, `useApiData`, `PageStatus`, `ConfirmButton`, `FormError`, `Notice`, `useSubmit`, `useT`, `useLang`, `dateFormat`, `plural`.
- Produces: `export function NotificationsPage(): ReactNode` (no props).

- `App.tsx` changes:
  - `AR`: `"Push notifications": "الإشعارات"` (Arabic to be read by the owner of the product).
  - `MORE_PAGES`: `{ path: "/notifications", label: "Push notifications" }` directly after Campaigns.
  - `OWNER_PAGES`: the same entry directly after Campaigns.
  - `switch`: `case "/notifications": content = <NotificationsPage />;`

- Page structure, top to bottom:
  1. `<section aria-labelledby="notifications-page-title">` with `<h2 id="notifications-page-title" tabIndex={-1} data-focus-after-change>` "Push notifications" and the intro paragraph.
  2. The explanation: a `<ul>` with the four explanation texts, always visible.
  3. `Notice` after a successful send; `FormError` for a failed request.
  4. When `blocked` is `"none"`: the form "New message" (`role="form"` with `aria-labelledby`, as the campaign form). It has one `<textarea>` with a `<label>`, `maxLength={150}`, `aria-describedby` that names the hint and the counter, and `aria-invalid` plus an error paragraph (`role="alert"`) when invalid. The counter is a plain paragraph (no live region: it would speak on each key). Then a `ConfirmButton` with `className="primary"`.
  5. When `blocked` is `"sent_for_day"` or `"suspended"`: no form and no "Send again" buttons; one paragraph with the blocked text in their place.
  6. `<h3>` "Sent messages", then the table (inside `<div className="table-scroll">`, with a `<caption>`, `scope="col"` headers) or the empty text. Message text cells have `dir="auto"`.
  7. The pager, only when there is more than one page: copy the `<nav aria-label="Pages" className="actions">` block of `members-page.tsx` (Previous / "Page x of y" / Next, with `aria-disabled`). Do not extract a shared component in this change.
- Behaviour:
  - Load `GET /api/notifications?page=N` with `useApiData`.
  - "Send": the confirm step calls `notificationCreateSchema.safeParse({ text })`. When invalid, show the schema's message under the box and focus the box; send nothing. When valid, `POST /api/notifications`.
  - "Send again": `POST /api/notifications/<id>/resend` with `{}`.
  - After a 201: show the answer (page 1), clear the box, show the `Notice`, focus the `h2`.
  - The counter shows `text.trim().length`.
  - Dates use `dateFormat(lang, { ..., timeZone: data.timeZone })`: `sentAt` and `nextSendAt` as date and time (`dateStyle: "medium", timeStyle: "short"`), `sendDay` as a date (`dateStyle: "medium"`, read as a UTC date, `timeZone: "UTC"`).
  - Cells for a message that is not sent yet: "Sent at" shows "Planned for {day}" while waiting; the two count cells show "–" with no number until the state is `sent`.

- Texts (English in code; Arabic in the page's `AR` map; Arabic to be read by the owner of the product):

| English | Arabic |
|---|---|
| `Push notifications` | `الإشعارات` |
| `Send a short message to your customers' wallet cards.` | `أرسل رسالة قصيرة إلى بطاقات المحفظة لدى الزبائن.` |
| `The message goes to customers who accepted offers and have your card in Apple Wallet or Google Wallet.` | `تصل الرسالة إلى الزبائن الذين وافقوا على العروض ولديهم بطاقتك في Apple Wallet أو Google Wallet.` |
| `A customer who already got a notification today sees the message on the card, but gets no lock-screen notification.` | `الزبون الذي وصله إشعار اليوم يرى الرسالة على البطاقة، لكن لا يصله إشعار على شاشة القفل.` |
| `A message sent outside 10:00 to 20:00 café time goes out at 10:00.` | `الرسالة المرسلة خارج الوقت من 10:00 إلى 20:00 بتوقيت المقهى تخرج عند 10:00.` |
| `You can send one message a day.` | `يمكنك إرسال رسالة واحدة في اليوم.` |
| `New message` | `رسالة جديدة` |
| `Message` | `الرسالة` |
| `Plain text, 1 to 150 characters. Customers see it as you write it.` | `نص عادي، من 1 إلى 150 حرفاً. يراه الزبائن كما تكتبه.` |
| `{count} of 150 characters` | `{count} من 150 حرفاً` |
| `Send` | `إرسال` |
| `The message is saved. It goes out to your customers between 10:00 and 20:00 café time.` | `تم حفظ الرسالة. تخرج إلى زبائنك بين 10:00 و20:00 بتوقيت المقهى.` |
| `You already sent a message for {day}. You can send the next one from {time}.` | `سبق أن أرسلت رسالة ليوم {day}. يمكنك إرسال الرسالة التالية ابتداءً من {time}.` |
| `Your café's plan is suspended. You cannot send messages.` | `خطة مقهاك موقوفة. لا يمكنك إرسال الرسائل.` |
| `Sent messages` | `الرسائل المرسلة` |
| `Sent messages, page {page} of {pages}` | `الرسائل المرسلة، الصفحة {page} من {pages}` |
| `No messages yet.` | `لا رسائل بعد.` |
| `Sent at` | `وقت الإرسال` |
| `State` | `الحالة` |
| `Cards reached` | `البطاقات التي وصلتها` |
| `Notified` | `وصلها إشعار` |
| `Actions` | `الإجراءات` |
| `Planned for {day}` | `مقرّرة ليوم {day}` |
| `Waiting` | `بالانتظار` |
| `Sending` | `قيد الإرسال` |
| `Sent` | `أُرسلت` |
| `Send again` | `إرسال مجدداً` |
| `Send again: {text}` | `إرسال مجدداً: {text}` |
| `Pages`, `Previous`, `Next`, `Page {page} of {pages}` | Copy the Arabic of these four keys from `members-page.tsx`. |

Plural texts for the confirm buttons (`plural(lang, FORMS, audience)`, in the shape of `CARDS` in `App.tsx`):

| Constant | English `one` / `other` | Arabic `one` / `two` / `few` / `other` |
|---|---|---|
| `SEND_TO` | `Yes, send to {n} card` / `Yes, send to {n} cards` | `نعم، أرسل إلى بطاقة واحدة` / `نعم، أرسل إلى بطاقتين` / `نعم، أرسل إلى {n} بطاقات` / `نعم، أرسل إلى {n} بطاقة` |
| `SEND_AGAIN_TO` | `Yes, send again to {n} card` / `Yes, send again to {n} cards` | `نعم، أرسل مجدداً إلى بطاقة واحدة` / `نعم، أرسل مجدداً إلى بطاقتين` / `نعم، أرسل مجدداً إلى {n} بطاقات` / `نعم، أرسل مجدداً إلى {n} بطاقة` |

`ConfirmButton` props: "Send" has `label="Send"`, `confirmLabel=plural(SEND_TO)`. "Send again" has `label="Send again"`, `name="Send again: {text}"`, `confirmLabel=plural(SEND_AGAIN_TO)`, `confirmName` = the confirm label followed by `: {text}`.

- [ ] **Step 1: Write the component tests** (`notifications-page.test.tsx`; stub `fetch` as `campaigns-page.test.tsx` does)

```ts
const SENT = { id: "8b2d2b63-8d66-4b1f-8b6f-1e5d2c3b4a51", text: "Closed on Friday", state: "sent", sendDay: "2026-12-09", sentAt: "2026-12-09T08:00:00.000Z", recipients: 12, notified: 9 };
const PAGE = { items: [SENT], total: 1, page: 1, pageSize: 20, audience: 14, timeZone: "Asia/Beirut", blocked: "none", nextSendAt: null };

it("counts the characters, asks before sending with the number of cards, and sends the trimmed text", async () => {
  // type "  Hello  " into the textbox "Message"
  expect(screen.getByText("5 of 150 characters")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
  // fetch was called with "/api/notifications", method POST, body {"text":"Hello"}
  // the answer has blocked "sent_for_day": the status notice shows, the textbox is gone, the h2 has focus
  expect(await screen.findByRole("status")).toHaveTextContent("The message is saved.");
});

it("does not send an empty message and says why at the box", async () => {
  // confirm with an empty box: no POST; the textbox is aria-invalid and has focus; "Write the message." is shown
});

it("lists a past message with its state and counts, and sends it again after a confirmation", async () => {
  const row = within(screen.getByRole("row", { name: /Closed on Friday/ }));
  expect(row.getByText("Sent")).toBeInTheDocument();
  expect(row.getByText("12")).toBeInTheDocument();
  expect(row.getByText("9")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send again: Closed on Friday" }));
  fireEvent.click(screen.getByRole("button", { name: "Yes, send again to 14 cards: Closed on Friday" }));
  // POST /api/notifications/8b2d2b63-8d66-4b1f-8b6f-1e5d2c3b4a51/resend with body {}
});

it("offers no Send and no Send again when a message is already sent for the day, and says when the next one can go", async () => {
  // PAGE with blocked "sent_for_day", nextSendAt "2026-12-10T18:00:00.000Z"
  expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Send again/ })).toBeNull();
  expect(screen.getByText(/^You already sent a message for .+\. You can send the next one from .+\.$/)).toBeInTheDocument();
});

it("says a suspended café cannot send", async () => {});

it("shows a waiting message as planned for its day, with no counts", async () => {
  // item { state: "waiting", sendDay: "2026-12-11", sentAt: null, recipients: null, notified: null }
  expect(screen.getByText(/^Planned for /)).toBeInTheDocument();
});

it("pages through the history 20 at a time", async () => {
  // total 21: "Page 1 of 2"; Next requests /api/notifications?page=2; Previous is aria-disabled on page 1
});
```

- [ ] **Step 2: Implement `notifications-page.tsx`** as the Interfaces block says.

- [ ] **Step 3: Change `App.tsx`** as the Interfaces block says. If `apps/dashboard/src/App.test.tsx` lists the navigation links, add "Push notifications" there.

- [ ] **Step 4: Verify**

Run: `pnpm typecheck && pnpm lint && pnpm check:migrations`
Expected: each command exits with code 0.

- [ ] **Step 5: Commit**

```bash
git add apps/dashboard/src/notifications-page.tsx apps/dashboard/src/notifications-page.test.tsx apps/dashboard/src/App.tsx apps/dashboard/src/App.test.tsx apps/dashboard/src/styles.css
git commit -m "feat(dashboard): add the Push notifications page, as the owner has no way to message customers at will"
```

---

### Task 8: Browser tests and README

**Files:**
- Create: `e2e/dashboard/notifications.spec.ts`
- Modify: `e2e/dashboard/shell.spec.ts` (the `SIGNED_IN` mocks; the path list near line 33), `e2e/dashboard/arabic.spec.ts` (the `SIGNED_IN` mocks; the path list near line 48), `e2e/dashboard/screens.spec.ts` (the `SIGNED_IN` mocks; `OWNER_PATHS`)
- Modify: `README.md`

**Interfaces:**
- Consumes: the page and the API shapes of Tasks 6 and 7; `mockApi`, `reply`, `SESSION` from `e2e/dashboard/api-mock.ts`.
- Produces: nothing for later tasks.

- [ ] **Step 1: Add the page to the three path lists and their mocks**

Add `"/notifications"` after `"/campaigns"` in each list. Add to each file's `SIGNED_IN` map:

```ts
"GET /api/notifications": reply(200, { items: [], total: 0, page: 1, pageSize: 20, audience: 0, timeZone: "Asia/Beirut", blocked: "none", nextSendAt: null }),
```

In `screens.spec.ts`, use a filled answer in place of the empty one, so the screens show the widest rows: one `sent` message of 150 characters with `recipients: 9999, notified: 9999`, one `sending`, one `waiting` (fake data only).

- [ ] **Step 2: Write `e2e/dashboard/notifications.spec.ts`**

Follow the set-up of `e2e/dashboard/campaigns.spec.ts` (session mock, `mockApi`).

```ts
test("sends a message after a confirmation and shows it in the history", async ({ page }) => {
  // GET answers PAGE (audience 14); POST /api/notifications checks the body and answers 201 with the new item and blocked "sent_for_day"
  await page.goto("/notifications");
  await page.getByRole("textbox", { name: "Message" }).fill("Closed on Friday");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.getByRole("button", { name: "Yes, send to 14 cards" }).click();
  expect(posted).toEqual({ text: "Closed on Friday" });
  await expect(page.getByRole("status")).toContainText("The message is saved.");
  await expect(page.getByRole("heading", { level: 2, name: "Push notifications" })).toBeFocused();
  await expect(page.getByRole("row", { name: /Closed on Friday/ })).toContainText("Waiting");
});

test("opens from the More group of the navigation and titles the window", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("link", { name: "Push notifications" }).click();
  await expect(page).toHaveURL(/\/notifications$/);
  await expect(page).toHaveTitle(`Push notifications · ${PRODUCT_NAME} Dashboard`);
});

test("shows the server's refusal when a message was already sent for the day", async ({ page }) => {
  // POST answers 409 { code: "CONFLICT", message: "You already sent a message for that day. You can send one message a day.", retryable: false }
  await expect(page.getByRole("alert")).toContainText("You already sent a message for that day.");
});

test("works in Arabic: the page, the confirm step and the refusal", async ({ page }) => {
  // switch with the "العربية" button; heading "الإشعارات"; confirm button "نعم، أرسل إلى 14 بطاقة"; the 409 shows the Arabic of the API message
});
```

- [ ] **Step 3: Update `README.md`**

Add a section `## Push notifications` directly after `## Welcome-back offers`, written as those sections are (bullets that start with a bold lead, routes and file names in backticks). It must say:

| Bullet lead | Content |
|---|---|
| **The page.** | Dashboard, Push notifications (`/notifications`); `GET`/`POST /api/notifications`, `POST /api/notifications/:id/resend`; owner only; 1 to 150 characters; the history, 20 to a page, with the state and the two counts; "Send again"; each send audited as `notification.sent` without the text. |
| **One a day.** | One message for each café for each send day (today before 20:00 café time, otherwise tomorrow), by the unique key on `cafe_messages`; a suspended café cannot send. |
| **Fan-out.** | Every 5 minutes (`sendCafeMessages`, `apps/worker/src/messages.ts`; café ids from `cafes_with_due_messages`, which returns ids only), only from 10:00 to 20:00 café time, 500 cards a batch, one `card_messages` row for each card opted in to offers; the audience is read at fan-out; a card with no pass gets a row too; a deleted card takes its rows. |
| **At most one notification a day.** | The row's `notify` is false when the card was told of a campaign, given a welcome-back offer or notified of another message that day; the campaign announcer and the welcome-back job skip a card with a notifying message today. |
| **On the passes.** | A field `message` of its own (Apple back field, Google text module): the send date and the text; the newest message stays until the next one; absent while offers are off; notifies only on its day and only when the opt-in is older than the row (`loadCardMessage`); Google notifies through `addMessage`, recorded in `google_passes.message_notified_at` before the write. No change to the pass layout versions. |

Then update the sentences that state the daily cap, so they name the owner's messages too: the "Announced on passes" bullet of "Quiet-hour campaigns", the offer bullet of "Welcome-back offers", and each place in "Apple Wallet" and "Google Wallet" that says only the offer field or the offer's message notifies. Search `README.md` for `changeMessage`, `TEXT_AND_NOTIFY`, `once a day` and `announceCampaigns` to find them. If the README lists the worker's jobs or the migrations by number, add the new job and `0046` there.

- [ ] **Step 4: Verify**

Run: `pnpm typecheck && pnpm lint && pnpm check:migrations`
Expected: each command exits with code 0.

- [ ] **Step 5: Commit**

```bash
git add e2e/dashboard/notifications.spec.ts e2e/dashboard/shell.spec.ts e2e/dashboard/arabic.spec.ts e2e/dashboard/screens.spec.ts
git commit -m "test(e2e): cover the Push notifications page, as each owner page must fit a phone and work in Arabic"
git add README.md
git commit -m "docs(readme): describe push notifications, as the README documents every feature"
```

---

### Task 9: Push, pull request and CI

**Files:** none.

**Interfaces:**
- Consumes: the commits of Tasks 1 to 8 on branch `feat/push-notifications`.

- [ ] **Step 1: Push the branch**

```bash
git push -u origin feat/push-notifications
```

- [ ] **Step 2: Open the pull request against `main`**

Title: `feat(dashboard): push notifications page`. Body: the goal, the link to the design file, the migration number (0046, expand-only), and the list of Arabic texts that the owner of the product must read (Tasks 3, 6 and 7).

```bash
gh pr create --base main --title "feat(dashboard): push notifications page" --body-file <file with the body>
```

- [ ] **Step 3: Read the CI result**

```bash
gh pr checks --watch
```

Expected: these four checks pass: "Typecheck, lint and migration check", "Unit tests", "Database tests", "Browser tests".

- [ ] **Step 4: Correct each failure**

For each failed check: read its log (`gh run view <run id> --log-failed`), correct the code or the test in the task that owns it, run the three local commands, commit with the same message style, push, and read the checks again. Do not run the tests locally. Stop when the four checks pass.
