import { withCafe, type Database } from "@cafe-loyalty/db";
import { sql, type Kysely } from "kysely";
import { encryptCardEmail, type CustomerSecrets } from "./customer-crypto.js";

/** Cards encrypted in one transaction. */
export const EMAIL_ENCRYPTION_BATCH = 200;

interface Log {
  error: (fields: Record<string, unknown>, message: string) => void;
}

/**
 * Encrypts every recovery email that has no ciphertext yet (migration 0044): the addresses stored before this release,
 * those a previous release wrote since (during a deploy or after a rollback) and those of a restored older backup. Café
 * by café (the ids from cafes_for_operator, which lists every café to the app role), inside the café's withCafe, a
 * batch of cards a transaction. Each card is updated only while it still holds the address that was read and no
 * ciphertext, so a change made meanwhile by a customer wins, a second run finds nothing, and a run that stops is taken
 * up by the next. A café that fails is logged (ids only) and left for the next start. Returns how many were encrypted.
 */
export async function encryptCardEmails(db: Kysely<Database>, secrets: Pick<CustomerSecrets, "phoneEncryption">, log: Log, batch = EMAIL_ENCRYPTION_BATCH): Promise<number> {
  const { rows } = await sql<{ cafe_id: string }>`SELECT cafe_id FROM app.cafes_for_operator()`.execute(db);
  let total = 0;
  for (const { cafe_id: cafeId } of rows) {
    try {
      // By id, so a card that is skipped (changed meanwhile) is never read again in this run.
      let after: string | undefined;
      for (;;) {
        const from = after;
        const done = await withCafe(db, cafeId, async (trx) => {
          const cards = await trx
            .selectFrom("cards")
            .select(["id", "email"])
            .where("email", "is not", null)
            .where("email_ciphertext", "is", null)
            .$if(from !== undefined, (query) => query.where("id", ">", from ?? ""))
            .orderBy("id")
            .limit(batch)
            .execute();
          let encrypted = 0;
          for (const card of cards) {
            if (card.email === null) {
              continue;
            }
            const updated = await trx
              .updateTable("cards")
              .set(encryptCardEmail(secrets, { cafeId, cardId: card.id }, card.email))
              .where("id", "=", card.id)
              .where("email", "=", card.email)
              .where("email_ciphertext", "is", null)
              .executeTakeFirst();
            encrypted += Number(updated.numUpdatedRows);
          }
          return { read: cards.length, last: cards.at(-1)?.id, encrypted };
        });
        total += done.encrypted;
        if (done.read < batch || done.last === undefined) {
          break;
        }
        after = done.last;
      }
    } catch (error) {
      log.error({ err: error, cafeId }, "card email encryption failed");
    }
  }
  return total;
}
