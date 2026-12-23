# Push notifications page: design

> 2026-12-11: the 10:00 to 20:00 window below was removed by the product owner's decision: messages go out at once, at any hour, on the café's date of the send (README, Push notifications).
>
> 2026-12-23: a café can send two messages a day, and a card can get two lock-screen notifications a day, instead of one of each, by the product owner's decision (migration 0051; README, Push notifications). The text below describes the first version.

Date: 2026-12-10. Status: waiting for approval.

## Intent

A café owner wants to tell their customers something now: an offer, or news such as changed opening hours. Today the
owner can only reach customers through quiet-hour campaigns and welcome-back offers, which the system sends by rule.
This page lets the owner write one short message and send it to the customers' wallet cards. It also lists the
messages already sent, and lets the owner send any of them again.

## Decided by the owner of the product

| Decision | Value |
|---|---|
| Audience | Only cards whose holder ticked the offers box (`cards.offers_opt_in_at` set). This agrees with privacy notice version 2: "If you tick the offers box, {cafe} may show offers on your card". No new notice version. |
| Where the message shows | In its own field on the wallet pass (not the offer field). The lock screen shows it once; the newest message then stays on the back of the pass, with its date. |
| History | The page lists the past messages, each with a "Send again" action. |

## Goals

1. The owner sends a free-text message from the dashboard to all cards in the audience.
2. A card in Apple Wallet or Google Wallet shows a lock-screen notification for it, within the limits below.
3. The owner sees each past message, when it was sent, and how many cards it reached.
4. The owner can send a past message again with one confirmed action.

## Non-goals

- No web push, SMS or email. The wallet passes are the only channel.
- No message on the web card page (`/c/...`) in this change.
- No scheduling for a chosen date, no audience segments, no images or links with a preview.
- No operator page for messages. The audit log records each send.
- No moderation of the text.

## Anti-goals

- A customer who did not tick the offers box must never get a message, also not a silent one on the pass.
- A card must never get more than one lock-screen notification a day from campaigns, welcome-back offers and messages
  together (the rule called AC 14 in the code).
- A retry or a second worker run must never notify a card twice for one send.

## Constraints found in the code

- Apple Wallet notifies only when a field that has a `changeMessage` changes value (`apps/server/src/apple-pass.ts`).
  Only the offer field has one today, and tests require all other builds to be silent.
- Google Wallet notifies through `addMessage` with `TEXT_AND_NOTIFY` (`apps/worker/src/google-wallet.ts`,
  `packages/db/src/wallet.ts`). It is skipped when the card's Apple pass is on a device. `offer_notified_at` is set
  before the write, so a retry does not notify twice.
- Pass delivery: a trigger marks the pass changed, `queueChangedPasses` queues a job in the same transaction, the
  jobs retry, and a sweep every 15 minutes queues undelivered passes again (`packages/db/src/job-queue.ts`,
  `apps/worker/src/jobs.ts`).
- Campaign announcements (`apps/worker/src/offers.ts`, migration 0013) are the closest existing pattern: a cron job,
  one `withCafe` transaction for each café, the café row locked with `forNoKeyUpdate`, batches of 500, one row for
  each card in `campaign_announcements`.
- Welcome-back offers go out only from 10:00 to 20:00 café time (`apps/worker/src/win-back.ts`).
- Migrations must be expand-only in this change (README, "Migrations"). The next number is 0046. A tenant table needs
  forced row-level security, the `cafe_isolation` policy, and entries in `Database`, `TABLE_COLUMNS` and `TENANT_KEY`
  (`packages/db/src/schema.ts`).

## Approaches

| Approach | Summary | Result |
|---|---|---|
| 1. Own message field on the pass | A new back field with its own `changeMessage` on Apple, a new text module plus `addMessage` on Google. | Chosen. A message and a campaign offer can show together, and the label fits news as well as offers. More work than approach 2. |
| 2. Reuse the offer field | A third kind of `CardOffer`. | Rejected. News would show under the label "Offer", and a message and a campaign offer would hide each other. |
| 3. Lock screen only | Notify, keep nothing on the pass. | Not possible: Apple Wallet notifies only on a visible field change. |

## Behaviour

### The page

- Address `/notifications`, label "Push notifications" (Arabic to be written with the other texts), in the "More"
  group of the owner navigation. Owner only: no device, no staff.
- Top: a form with one text box (1 to 150 characters after trimming; plain text, shown as written, no markup), a
  character count, and a "Send" button with a confirmation step that states the number of cards in the audience now.
- A short explanation, always visible, that says:
  - the message goes to customers who accepted offers and have the card in Apple Wallet or Google Wallet;
  - a customer who already got a notification today sees the message on the card but gets no lock-screen
    notification;
  - a message sent outside 10:00 to 20:00 café time goes out at 10:00;
  - one message a day.
- Below: the past messages, newest first, 20 to a page. Each row: the text, the send time in café time, the state
  (waiting, sending, sent), the number of cards it reached and the number of those notified, and "Send again" with a
  confirmation step.
- When the café has already sent a message today, "Send" and "Send again" are not available and the page says when
  the next one can be sent.

### Sending

1. `POST /api/notifications` (`access: "owner"`, body `{ text }`) and `POST /api/notifications/:id/resend` create a
   row in `cafe_messages` in a `withCafe` transaction that locks the café row. The row records its send day
   (`send_day`, a café-local date): today when the café's local time is before 20:00, otherwise tomorrow. They refuse
   with `CONFLICT` when the café already has a message with the same send day (a unique key on the café and the send
   day), and when the café's plan is `suspended`. The limit thus counts the day the customers get the message, not
   the day the owner wrote it. A resend
   copies the text of the given message into a new row that records `resent_from`. Both are audited
   (`notification.sent`, with the message id and, for a resend, the source id; not the text).
2. A worker cron job (every 5 minutes, as `announceCampaigns`) takes each café that has an unfinished message whose
   send day has come and whose local time is from 10:00 to 20:00. A fan-out that 20:00 cuts off continues at 10:00.
   The time of the `card_messages` row is "the send" everywhere: the date on the pass and the send time in the list. For each such message, in batches of 500 and with the café row locked, it
   inserts one row in `card_messages` for each card in the audience that has none for this message. Then it marks the
   message finished and stores the two counts on it.
3. Each `card_messages` row records `notify`: true only when the card has had no campaign announcement, no
   welcome-back offer and no other notifying message on the same café-local day. `announceCampaigns` and
   `runWinBack` get the mirror rule: they skip a card that has a notifying message today. A skipped card is not told
   of that campaign or offer on that day; it is told on the next day the rule allows, exactly as a card that was told
   of another campaign today is treated now.
4. The insert marks the card's passes changed (a trigger, as in migration 0013), and `queueChangedPasses` queues the
   pass jobs in the same transaction. Delivery, retries and the sweep are the existing ones.

The audience is read when the worker fans the message out, not when the owner presses Send. A card deleted later
takes its `card_messages` rows with it; the counts stored on the message keep the history true.

### On the pass

- The pass shows the card's newest `card_messages` row while the card's offers opt-in is set. Otherwise the field is
  absent. Turning offers off in the card's settings therefore removes the message. The message stays until a newer
  one replaces it; its date tells the customer how old it is.
- The stored `notify` flag is not the full rule. As for the offer field today (`mayNotify` in
  `packages/db/src/offers.ts`), a pass build notifies only when also the row was created today in café time and the
  card's opt-in is older than the row. A phone that fetches the pass on a later day, or a customer who turns offers
  off and on again, therefore gets no late or second notification.
- Apple: a back field `message` whose value is the send date in the pass language followed by the text. The field
  has a `changeMessage` only when the row's `notify` is true. The date in the value makes a resend with the same text
  a value change, so it notifies.
- Google: a `textModulesData` entry `message` with the same content. When `notify` is true, the worker also calls
  `addMessage` with `TEXT_AND_NOTIFY` and the message id as its id, under the same rules as offers (not when the Apple pass
  is on a device; only when the pass existed before the row; mark as notified before the write, in a new column of
  its own, not `offer_notified_at`).

## Data

Migration 0046 (expand):

| Table | Columns | Notes |
|---|---|---|
| `cafe_messages` | `id`, `cafe_id`, `body`, `created_by` (owner id), `created_at`, `send_day` (date; unique with `cafe_id`), `resent_from` (nullable, same table), `finished_at` (nullable), `recipients` (nullable int), `notified` (nullable int) | Row-level security as other tenant tables. A check on the body length. |
| `card_messages` | `cafe_id`, `message_id`, `card_id`, `notify` boolean, `created_at`; primary key (`message_id`, `card_id`); composite foreign keys to `cards` and `cafe_messages` with `ON DELETE CASCADE` | Row-level security. A trigger marks the card's passes changed on insert. An index for "newest row of a card". |

Plus a column on `google_passes` for the time of the last message notification, and a `cl_owner` security-definer
function that returns the ids of the cafés with an unfinished message that is due and whether each is inside 10:00 to
20:00 local time, as `campaigns_to_announce` and `cafes_for_win_back` do.

## Calls made by the designer (correct them if wrong)

| Call | Reason |
|---|---|
| One message a day for each café, enforced in the database transaction, not by the in-memory rate limiter | The limit must hold across restarts, and it protects customers from a flood. |
| 150 characters | A lock-screen notification cuts longer text. |
| An owner message stops campaign and welcome-back announcements for the same card on the same day | The cap of one notification a day needs it. The other way (announce them silently) needs a notify flag on two more tables and changes both pass builders. |
| The message stays on the pass until the next one; no expiry | The field shows its date. An expiry needs a second cron step that marks passes changed; add it when owners ask. |
| Messages wait for 10:00 to 20:00 café time | Same rule as welcome-back offers: nothing new at night. |
| A suspended café cannot send | It already cannot take new customers. |
| A card with no pass still gets a `card_messages` row | A customer who adds the card to a wallet later then sees the newest message. "Reached" counts only cards that have an Apple registration or a Google pass at fan-out. |
| The audit entry does not hold the text | The text is in `cafe_messages`. |
| The page path is `/notifications` and the name "Push notifications" | "Pushed notifications" is not the usual English term. |

## Left to the builder

- The exact field label and `changeMessage` strings in English and Arabic, and all page texts.
- Whether the pass layout version must rise for either wallet.
- The names of the worker job, the route file and the page file, following the campaigns files.
- Whether the history list reuses the Customers page's paging component.
- Tests: unit and integration tests as for campaigns. They run in CI only.

## Release

One pull request, one release: the migration is expand-only and the page is new, so there is no contract step and no
order rule between the server and the worker beyond the usual deploy.
