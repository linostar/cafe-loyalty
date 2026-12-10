import { sql, type Transaction } from "kysely";
import type { Database } from "./schema.js";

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

/**
 * The message a card's passes show, inside withCafe for the card's café: the one it was sent last. Undefined when the
 * card is not opted in to offers (as for offers, only then do passes have the field) or has no message. As for an offer,
 * the message may notify only when sent today in the café's time zone (a late fetch stays silent) to a card opted in by
 * then (opting out and in again shows it silently), and only when the card's row says notify.
 */
export async function loadCardMessage(trx: Transaction<Database>, cardId: string): Promise<CardMessage | undefined> {
  const card = await trx.selectFrom("cards").select("offers_opt_in_at").where("id", "=", cardId).executeTakeFirst();
  if (card?.offers_opt_in_at == null) {
    return undefined;
  }
  const optedInAt = card.offers_opt_in_at;
  const row = await trx
    .selectFrom("card_messages")
    .innerJoin("cafe_messages", "cafe_messages.id", "card_messages.message_id")
    .innerJoin("cafes", "cafes.id", "card_messages.cafe_id")
    .select([
      "cafe_messages.id",
      "cafe_messages.body",
      "card_messages.created_at",
      sql<string>`to_char(card_messages.created_at AT TIME ZONE cafes.time_zone, 'YYYY-MM-DD')`.as("sent_day"),
      sql<boolean>`card_messages.notify
        AND card_messages.created_at >= date_trunc('day', now() AT TIME ZONE cafes.time_zone) AT TIME ZONE cafes.time_zone
        AND ${optedInAt} <= card_messages.created_at`.as("may_notify"),
    ])
    .where("card_messages.card_id", "=", cardId)
    .orderBy("card_messages.created_at", "desc")
    .orderBy("card_messages.message_id")
    .limit(1)
    .executeTakeFirst();
  return row && { messageId: row.id, body: row.body, sentAt: row.created_at, sentDay: row.sent_day, mayNotify: row.may_notify };
}
