import { setLookup, type AuditActorType, type Database } from "@cafe-loyalty/db";
import { sql, type Transaction } from "kysely";
import { audit, now } from "./db-helpers.js";

/** SQLSTATE of an ON DELETE RESTRICT foreign key refusing a delete. */
const RESTRICT_VIOLATION = "23001";

/** Who deletes a card: the customer themselves (the web card and the recovery link), or the café's owner or the operator from a Members page. */
export type CardDeleter = { actorType: "system"; actorId: null; source: "customer" } | { actorType: Extract<AuditActorType, "owner" | "operator">; actorId: string; source: "owner" | "operator" };

const BY_CUSTOMER: CardDeleter = { actorType: "system", actorId: null, source: "customer" };

/**
 * Gives the number to the oldest card of the café that waits for it (claimed_customer_id, set at signup when the number
 * already had a card here), once the number's card is gone; with none waiting, nothing happens. The number is still
 * disputed when another card keeps waiting, so the linked card is marked then, and only then: it is not stamped by
 * number until the owner confirms it (members-routes.ts). Audited, without personal data.
 */
async function linkWaitingCard(trx: Transaction<Database>, cafeId: string, customerId: string): Promise<void> {
  // Two rows tell whether another card keeps waiting. Locked, so a concurrent deletion or stamp of them waits for this
  // one; a concurrent signup is not held back by these locks (it locks the number's card first, see customer-pages.ts).
  const [next, other] = await trx
    .selectFrom("cards")
    .select("id")
    .where("cafe_id", "=", cafeId)
    .where("claimed_customer_id", "=", customerId)
    .orderBy("created_at")
    .orderBy("id")
    .limit(2)
    .forUpdate()
    .execute();
  if (next === undefined) {
    return;
  }
  await trx
    .updateTable("cards")
    .set({ customer_id: customerId, claimed_customer_id: null, ...(other === undefined ? {} : { phone_disputed_at: now() }) })
    .where("id", "=", next.id)
    .execute();
  await audit(trx, { cafeId, actorType: "system", actorId: null, action: "card.phone_linked", entityType: "card", entityId: next.id, changes: { source: "card_deleted" } });
}

/**
 * Deletes a card, with its Apple and Google passes, the Apple registrations, and its feedback requests and messages
 * (foreign key cascades), and, if that was its customer's (the phone number's) last card or claim anywhere, the
 * customer too (AC 9). Inside the card's café (withCafe). The one deletion there is: the customer's own, and the owner's
 * and the operator's from the Members pages, which differ only in the audit entry's actor and `source`.
 * A card with a number (customer_id) first hands it to the oldest card here that waits for it (linkWaitingCard). A card
 * that waits (claimed_customer_id) has no number of its own, and its customer is tried the same way, unless the number's
 * card is still in this café: the foreign key would refuse the delete, and its check would wait for that card's
 * deletion, which may in turn wait for this one (linkWaitingCard locks the waiting cards), a deadlock. A plain read, with
 * no lock, sees that card also while another transaction is deleting it; that transaction then deletes the customer
 * itself, as it finds no waiting card left. Both ids are read from the row deleted, not from the caller's copy: a
 * recovery link deleting two cards of one café may have linked the second since the caller read it.
 * The customer's ON DELETE RESTRICT foreign keys (customer_id and claimed_customer_id) decide "anywhere", since this
 * café's view cannot see other cafés' cards; their refusal (restrict_violation, 23001) is rolled back to a savepoint and
 * leaves the customer for those cards.
 */
export async function deleteCard(trx: Transaction<Database>, card: { id: string; cafe_id: string }, by: CardDeleter = BY_CUSTOMER): Promise<void> {
  await audit(trx, { cafeId: card.cafe_id, actorType: by.actorType, actorId: by.actorId, action: "card.deleted", entityType: "card", entityId: card.id, changes: { source: by.source } });
  const deleted = await trx.deleteFrom("cards").where("id", "=", card.id).returning(["customer_id", "claimed_customer_id"]).executeTakeFirst();
  const customerId = deleted?.customer_id ?? deleted?.claimed_customer_id ?? null;
  if (customerId === null) {
    return;
  }
  if (deleted?.customer_id !== null) {
    await linkWaitingCard(trx, card.cafe_id, customerId);
  } else if ((await trx.selectFrom("cards").select("id").where("cafe_id", "=", card.cafe_id).where("customer_id", "=", customerId).executeTakeFirst()) !== undefined) {
    return;
  }
  await setLookup(trx, { customerId });
  await sql`SAVEPOINT delete_customer`.execute(trx);
  try {
    await trx.deleteFrom("customers").where("id", "=", customerId).execute();
    await sql`RELEASE SAVEPOINT delete_customer`.execute(trx);
  } catch (error) {
    if ((error as { code?: unknown }).code !== RESTRICT_VIOLATION) {
      throw error;
    }
    await sql`ROLLBACK TO SAVEPOINT delete_customer`.execute(trx);
    await sql`RELEASE SAVEPOINT delete_customer`.execute(trx);
  }
}
