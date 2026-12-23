import { NOTIFICATIONS_PER_DAY } from "@cafe-loyalty/shared";
import { queueChangedPasses, withCafe, type Database, type PgBoss } from "@cafe-loyalty/db";
import { sql, type Kysely } from "kysely";
import type { Logger } from "pino";

/**
 * Every 5 minutes, off the campaign announcer's minutes: the net for a message whose job from the server was lost (a
 * server without a job queue, a job failed past its retries). The server's job sends a message at once.
 */
export const MESSAGES_CRON = "2-57/5 * * * *";
/** Cards reached per transaction. ponytail: a fixed batch; the same run takes the next one until the message is finished. */
export const MESSAGES_BATCH = 500;

/**
 * Sends each café's waiting owner messages (design 2026-12-10), or only café `onlyCafeId`'s when it is given (the job
 * the server queues for a café's send; the 5-minute run gives none and sends every café): for each café with a message
 * due (from a function that runs as the owner role and returns ids only, migration 0046), one withCafe transaction for each batch of
 * MESSAGES_BATCH cards, holding the café's row like the campaign announcer and the win-back job, so the three share
 * AC 14's daily cap without racing. A batch locks the café, takes the café's oldest unfinished message whose send day
 * has come, at any hour of the café's day, and gives it to the next cards opted in to offers that have no row for it.
 * A card's row notifies only when the card was notified fewer than NOTIFICATIONS_PER_DAY times today in the café's time
 * zone, by a campaign, a welcome-back offer or another message; the campaign announcer and the win-back job in turn skip
 * a card a message notified today, so what the system sends by rule never uses up the owner's messages. The cards' passes
 * are queued in the same transaction (a trigger marks them). The batch that reaches the last card finishes the
 * message with the counts of the cards that have a pass on a device (Google, or Apple with a registration) and of
 * those notified.
 */
export async function sendCafeMessages(
  boss: PgBoss,
  db: Kysely<Database>,
  logger: Logger,
  onlyCafeId?: string,
): Promise<{ cafes: number; messages: number; cards: number }> {
  // Messages go out at any hour. The function (migration 0046, deployed, so unchanged) still takes delivery hours: 0 to
  // 24 makes its in_hours true at every hour (0 <= hour < 24), and in_hours is not read.
  const { rows } = await boss.getDb().executeSql("SELECT cafe_id FROM app.cafes_with_due_messages(0, 24)");
  const due = (rows as { cafe_id: string }[]).filter((row) => onlyCafeId === undefined || row.cafe_id === onlyCafeId);
  const totals = { cafes: due.length, messages: 0, cards: 0 };
  const failures: unknown[] = [];
  for (const { cafe_id: cafeId } of due) {
    // One café's failure leaves the others sent; the job fails afterwards, for pg-boss to retry.
    try {
      for (;;) {
        const batch = await withCafe(db, cafeId, async (trx) => {
          // NO KEY UPDATE, like the campaign announcer: serializes the jobs without blocking inserts that reference the café.
          const cafe = await trx
            .selectFrom("cafes")
            .select(sql<string>`to_char((now() AT TIME ZONE time_zone)::date, 'YYYY-MM-DD')`.as("today"))
            .where("id", "=", cafeId)
            .forNoKeyUpdate()
            .executeTakeFirstOrThrow();
          const message = await trx
            .selectFrom("cafe_messages")
            .select("id")
            .where("finished_at", "is", null)
            .where(sql<boolean>`send_day <= ${cafe.today}::date`)
            .orderBy("send_day")
            .orderBy("day_slot")
            .limit(1)
            .executeTakeFirst();
          if (message === undefined) {
            return undefined;
          }
          const { rows: inserted } = await sql<{ card_id: string }>`
            INSERT INTO card_messages (cafe_id, message_id, card_id, notify, created_at)
            SELECT cards.cafe_id, ${message.id}::uuid, cards.id,
                   -- Notified as often as a card may be in a day, by campaigns, welcome-back offers and messages: shown silently (AC 14).
                   (SELECT count(*) FROM campaign_announcements a WHERE a.card_id = cards.id AND a.announced_at >= d.day_start)
                   + (SELECT count(*) FROM card_lapses l WHERE l.card_id = cards.id AND l.offered_at >= d.day_start)
                   + (SELECT count(*) FROM card_messages m WHERE m.card_id = cards.id AND m.notify AND m.created_at >= d.day_start)
                   < ${NOTIFICATIONS_PER_DAY}::int,
                   -- The time of this read, not of the transaction's start (the column's default now()): a card that opted in
                   -- after the transaction began but before this read must not get a row older than its opt-in, which
                   -- loadCardMessage would then never let notify.
                   clock_timestamp()
              FROM cards
              JOIN cafes ON cafes.id = cards.cafe_id
              CROSS JOIN LATERAL (SELECT date_trunc('day', now() AT TIME ZONE cafes.time_zone) AT TIME ZONE cafes.time_zone AS day_start) AS d
             WHERE cards.offers_opt_in_at IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM card_messages sent WHERE sent.message_id = ${message.id}::uuid AND sent.card_id = cards.id)
             ORDER BY cards.id
             LIMIT ${MESSAGES_BATCH}::int
            RETURNING card_id`.execute(trx);
          await queueChangedPasses(
            boss,
            trx,
            cafeId,
            inserted.map((row) => row.card_id),
          );
          const finished = inserted.length < MESSAGES_BATCH;
          if (finished) {
            // The counts cover the whole message, all its batches.
            await sql`
              WITH reached AS (
                SELECT card_messages.notify
                  FROM card_messages
                  JOIN cards ON cards.id = card_messages.card_id
                 WHERE card_messages.message_id = ${message.id}::uuid
                   AND (
                     EXISTS (SELECT 1 FROM google_passes g WHERE g.card_id = cards.id AND g.epoch = cards.epoch)
                     OR EXISTS (
                       SELECT 1 FROM apple_passes a
                        WHERE a.card_id = cards.id AND a.epoch = cards.epoch
                          AND EXISTS (SELECT 1 FROM apple_pass_registrations r WHERE r.pass_id = a.id)
                     )
                   )
              )
              UPDATE cafe_messages
                 SET finished_at = now(),
                     recipients = (SELECT count(*) FROM reached)::int,
                     notified = (SELECT count(*) FROM reached WHERE notify)::int
               WHERE id = ${message.id}::uuid`.execute(trx);
          }
          return { messageId: message.id, cards: inserted.length, finished };
        });
        if (batch === undefined) {
          break;
        }
        logger.info({ cafeId, ...batch }, "café message sent");
        totals.cards += batch.cards;
        totals.messages += batch.finished ? 1 : 0;
      }
    } catch (error) {
      logger.error({ err: error, cafeId }, "café message send failed");
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${String(failures.length)} of ${String(due.length)} cafés' messages failed.`);
  }
  return totals;
}
