import { withCafe, type AuditActorType, type Database } from "@cafe-loyalty/db";
import { ApiError, MEMBERS_PAGE_SIZE, apiText, membersRequestSchema, normalizePhoneInput, ownerEmailSchema, phoneDisputeClearSchema, type MembersPage, type MembersRequest } from "@cafe-loyalty/shared";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely, type Transaction } from "kysely";
import { z } from "zod";
import { operatorOf, ownerOf } from "./access.js";
import { decryptPhone, emailLookup, phoneLookup, readCardEmail, type CustomerSecrets } from "./customer-crypto.js";
import { CONTACT_SHARED_FROM_VERSION } from "./customer-html.js";
import { audit } from "./db-helpers.js";
import { parseInput } from "./http-errors.js";

export interface MembersRoutesOptions {
  db: Kysely<Database>;
  /** The phone lookup pepper (full-number search) and encryption keys (the numbers shown). */
  secrets: CustomerSecrets;
}

const idParams = z.object({ id: z.uuid("Use a café from the list.") });
const cardNotFound = () => new ApiError("NOT_FOUND", apiText("This member's card does not exist. Reload the page to see the current list."));
const cardParams = z.object({ id: z.uuid(apiText("This member's card does not exist. Reload the page to see the current list.")) });

/**
 * A card's dispute as the members list names it and the clear route matches it: its time cut to the millisecond and
 * written as ISO 8601 UTC, both by the database. The column keeps microseconds, which a JSON date does not, so a value
 * read into a Date and sent back would not equal the column; cut in SQL on both sides, the two always agree.
 */
const DISPUTED_AT = sql<string | null>`to_char(date_trunc('milliseconds', cards.phone_disputed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const disputedAgain = () =>
  new ApiError("CONFLICT", apiText("This number was disputed again after this page was loaded. Check the list, then confirm the number again if it is still this member's."));

/** `text` as an ILIKE pattern matching it anywhere, its own %, _ and \ matched as themselves. */
const containing = (text: string): string => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/**
 * A page of the café's members (cards), newest first, in the café's transaction, and an audit entry for the view (no
 * query, no personal data). A search is a full phone number or a full email address (each matched by its lookup hash,
 * the address read as the customer pages store it: addresses are encrypted, so part of one finds nothing), and any
 * text that is no phone number is also searched as part of a name. A card whose holder accepted the first privacy notice shows only its name: its number and
 * email are neither returned nor searched, so a search cannot tell that they belong to it either.
 */
export async function loadMembers(
  trx: Transaction<Database>,
  secrets: CustomerSecrets,
  request: MembersRequest,
  actor: { cafeId: string; actorType: AuditActorType; actorId: string },
  log: { error: (fields: Record<string, unknown>, message: string) => void },
): Promise<MembersPage> {
  const text = request.query ?? "";
  const phone = text === "" ? null : normalizePhoneInput(text);
  const shared = sql<boolean>`cards.privacy_notice_version >= ${CONTACT_SHARED_FROM_VERSION}`;
  let cards = trx.selectFrom("cards").leftJoin("customers", "customers.id", "cards.customer_id");
  if (phone !== null) {
    cards = cards.where("customers.phone_lookup", "=", phoneLookup(secrets, phone)).where(shared);
  } else if (text !== "") {
    const pattern = containing(text);
    const email = ownerEmailSchema.safeParse(text);
    cards = email.success
      ? cards.where(sql<boolean>`(cards.holder_name ILIKE ${pattern} OR (cards.email_lookup = ${emailLookup(secrets, email.data)} AND ${shared}))`)
      : cards.where("cards.holder_name", "ilike", pattern);
  }
  const { total } = await cards.select(sql<string>`count(*)`.as("total")).executeTakeFirstOrThrow();
  const rows = await cards
    .select([
      "cards.id",
      "cards.holder_name",
      "cards.email",
      "cards.email_ciphertext",
      "cards.email_key_id",
      "cards.stamps",
      "cards.created_at",
      DISPUTED_AT.as("phone_disputed_at"),
      "customers.phone_ciphertext",
      "customers.phone_key_id",
      shared.as("contact_shared"),
    ])
    .orderBy("cards.created_at", "desc")
    .orderBy("cards.id", "desc")
    .limit(MEMBERS_PAGE_SIZE)
    .offset((request.page - 1) * MEMBERS_PAGE_SIZE)
    .execute();
  await audit(trx, { ...actor, action: "members.viewed", entityType: "cafe", entityId: actor.cafeId, changes: { page: request.page, searched: text !== "" } });
  return {
    items: rows.map((row) => ({
      cardId: row.id,
      name: row.holder_name,
      phone: row.contact_shared && row.phone_ciphertext !== null && row.phone_key_id !== null ? decryptPhone(secrets, row.phone_key_id, row.phone_ciphertext) : null,
      email: row.contact_shared ? readCardEmail(secrets, { cafeId: actor.cafeId, cardId: row.id }, row, log) : null,
      contactShared: row.contact_shared,
      stamps: row.stamps,
      phoneDisputedAt: row.phone_disputed_at,
      joinedAt: row.created_at.toISOString(),
    })),
    total: Number(total),
    query: text,
    page: request.page,
    pageSize: MEMBERS_PAGE_SIZE,
  };
}

/**
 * The Members page: the café's cards with their holders' names, numbers and emails, for the owner (`POST /members`) and
 * the operator (`POST /admin/cafes/:id/members`), never a device. Both see which numbers are disputed; only the owner clears one. POST, so what is searched stays out of addresses.
 */
export function membersRoutes(app: FastifyInstance, options: MembersRoutesOptions, done: (error?: Error) => void): void {
  const { db, secrets } = options;

  app.post("/members", { config: { access: "owner" } }, async (request) => {
    const owner = ownerOf(request);
    const body = parseInput(membersRequestSchema, request.body);
    return withCafe(db, owner.cafeId, (trx) => loadMembers(trx, secrets, body, { cafeId: owner.cafeId, actorType: "owner", actorId: owner.ownerId }, request.log));
  });

  /**
   * The owner confirms that a card's holder owns its number, which a later signup with the same number put in doubt
   * (customer-pages.ts): the dispute is cleared, and the card is stamped by number again once it was scanned by its QR
   * (phone_confirmed_at, stamping.ts). Only the owner, who knows the customer, never the
   * operator or a device; only a card of the owner's own café is found (row-level security). The request names the
   * dispute the owner saw (phoneDisputedAt, as the list gave it) and one UPDATE clears only that one: a card disputed
   * again since, which a page loaded earlier (another tab) does not show, answers CONFLICT and keeps its mark, with no
   * audit entry. Sent again, or for a card that is not disputed, it changes nothing and answers the same. A new signup
   * with the number disputes it again.
   */
  app.post("/members/:id/phone-dispute/clear", { config: { access: "owner" } }, async (request, reply) => {
    const owner = ownerOf(request);
    const { id } = parseInput(cardParams, request.params);
    // Not parseInput: its top-level message ("Some fields are missing…") is all that a page loaded before the request
    // named a dispute shows, and trying again cannot help that page. The instruction itself is the message.
    const parsed = phoneDisputeClearSchema.safeParse(request.body);
    if (!parsed.success) {
      const reload = apiText("Reload the page, then confirm the number again.");
      throw new ApiError("VALIDATION_FAILED", reload, [{ path: "phoneDisputedAt", issue: reload }]);
    }
    const body = parsed.data;
    const changed = await withCafe(db, owner.cafeId, async (trx) => {
      const cleared = await trx
        .updateTable("cards")
        .set({ phone_disputed_at: null })
        .where("id", "=", id)
        // Compared as the text the list sent, with no cast: a value PostgreSQL cannot read as a time matches nothing.
        .where(sql<boolean>`${DISPUTED_AT} = ${body.phoneDisputedAt}`)
        .executeTakeFirst();
      if (cleared.numUpdatedRows === 0n) {
        const card = await trx.selectFrom("cards").select("phone_disputed_at").where("id", "=", id).executeTakeFirst();
        if (card === undefined) {
          throw cardNotFound();
        }
        if (card.phone_disputed_at !== null) {
          throw disputedAgain();
        }
        return false;
      }
      await audit(trx, { cafeId: owner.cafeId, actorType: "owner", actorId: owner.ownerId, action: "card.phone_dispute_cleared", entityType: "card", entityId: id });
      return true;
    });
    if (changed) {
      request.log.info({ cafeId: owner.cafeId, ownerId: owner.ownerId }, "card phone dispute cleared");
    }
    return reply.code(204).send();
  });

  app.post("/admin/cafes/:id/members", { config: { access: "operator" } }, async (request) => {
    const operator = operatorOf(request);
    const { id } = parseInput(idParams, request.params);
    const body = parseInput(membersRequestSchema, request.body);
    return withCafe(db, id, async (trx) => {
      // The one café id from a route (CLAUDE.md, Results and plans): checked to exist inside its own withCafe.
      if ((await trx.selectFrom("cafes").select("id").where("id", "=", id).executeTakeFirst()) === undefined) {
        throw new ApiError("NOT_FOUND", apiText("This café no longer exists. Reload the list."));
      }
      return loadMembers(trx, secrets, body, { cafeId: id, actorType: "operator", actorId: operator.operatorId }, request.log);
    });
  });

  done();
}
