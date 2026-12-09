import { setLookup, type AuditActorType, type Database } from "@cafe-loyalty/db";
import { sql, type Transaction } from "kysely";
import { audit } from "./db-helpers.js";

/** SQLSTATE of an ON DELETE RESTRICT foreign key refusing a delete. */
const RESTRICT_VIOLATION = "23001";

/** Who deletes a card: the customer themselves (the web card and the recovery link), or the café's owner or the operator from a Members page. */
export type CardDeleter = { actorType: "system"; actorId: null; source: "customer" } | { actorType: Extract<AuditActorType, "owner" | "operator">; actorId: string; source: "owner" | "operator" };

const BY_CUSTOMER: CardDeleter = { actorType: "system", actorId: null, source: "customer" };

/**
 * Deletes a card, with its Apple and Google passes, the Apple registrations, and its feedback requests and messages
 * (foreign key cascades), and, if that was its customer's last card anywhere, the customer (the phone number) too
 * (AC 9). Inside the card's café (withCafe). The one deletion there is: the customer's own, and the owner's and the
 * operator's from the Members pages, which differ only in the audit entry's actor and `source`.
 * The customer's ON DELETE RESTRICT foreign key decides "anywhere", since this café's view cannot see other cafés'
 * cards; its refusal (restrict_violation, 23001) is rolled back to a savepoint and leaves the customer for those cards.
 */
export async function deleteCard(trx: Transaction<Database>, card: { id: string; cafe_id: string; customer_id: string | null }, by: CardDeleter = BY_CUSTOMER): Promise<void> {
  await audit(trx, { cafeId: card.cafe_id, actorType: by.actorType, actorId: by.actorId, action: "card.deleted", entityType: "card", entityId: card.id, changes: { source: by.source } });
  await trx.deleteFrom("cards").where("id", "=", card.id).execute();
  if (card.customer_id === null) {
    return;
  }
  await setLookup(trx, { customerId: card.customer_id });
  await sql`SAVEPOINT delete_customer`.execute(trx);
  try {
    await trx.deleteFrom("customers").where("id", "=", card.customer_id).execute();
    await sql`RELEASE SAVEPOINT delete_customer`.execute(trx);
  } catch (error) {
    if ((error as { code?: unknown }).code !== RESTRICT_VIOLATION) {
      throw error;
    }
    await sql`ROLLBACK TO SAVEPOINT delete_customer`.execute(trx);
    await sql`RELEASE SAVEPOINT delete_customer`.execute(trx);
  }
}
