import { withCafe, type AuditActorType, type Database } from "@cafe-loyalty/db";
import { ApiError, MEMBERS_PAGE_SIZE, apiText, membersRequestSchema, normalizePhoneInput, ownerEmailSchema, phoneDisputeClearSchema, type MembersPage, type MembersRequest } from "@cafe-loyalty/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { sql, type Kysely, type Transaction } from "kysely";
import { z } from "zod";
import { operatorOf, ownerOf } from "./access.js";
import { deleteCard, type CardDeleter } from "./card-deletion.js";
import { decryptPhone, emailLookup, phoneLookup, readCardEmail, type CustomerSecrets } from "./customer-crypto.js";
import { CONTACT_SHARED_FROM_VERSION } from "./customer-html.js";
import { audit } from "./db-helpers.js";
import { parseInput, rateLimited } from "./http-errors.js";
import { RateLimiter } from "./rate-limit.js";

export interface MembersRoutesOptions {
  db: Kysely<Database>;
  /** The phone lookup pepper (full-number search) and encryption keys (the numbers shown). */
  secrets: CustomerSecrets;
}

/** The most members one owner, or one operator, may delete in an hour. */
export const MEMBER_DELETIONS_PER_HOUR = 30;

const idParams = z.object({ id: z.uuid("Use a café from the list.") });
const cafeCardParams = z.object({ id: z.uuid("Use a café from the list."), cardId: z.uuid(apiText("This customer's card does not exist. Reload the page to see the current list.")) });
const cardNotFound = () => new ApiError("NOT_FOUND", apiText("This customer's card does not exist. Reload the page to see the current list."));
const cardParams = z.object({ id: z.uuid(apiText("This customer's card does not exist. Reload the page to see the current list.")) });

/**
 * A card's dispute as the members list names it and the clear route matches it: its time cut to the millisecond and
 * written as ISO 8601 UTC, both by the database. The column keeps microseconds, which a JSON date does not, so a value
 * read into a Date and sent back would not equal the column; cut in SQL on both sides, the two always agree.
 */
const DISPUTED_AT = sql<string | null>`to_char(date_trunc('milliseconds', cards.phone_disputed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const disputedAgain = () =>
  new ApiError("CONFLICT", apiText("This number was disputed again after this page was loaded. Check the list, then confirm the number again if it is still this customer's."));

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
      sql<boolean>`cards.claimed_customer_id IS NOT NULL`.as("claims_number"),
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
      // Only for a holder who agreed to share contact details: for the first notice, even this would tell about their number.
      phoneWaiting: row.contact_shared && row.claims_number,
      joinedAt: row.created_at.toISOString(),
    })),
    total: Number(total),
    query: text,
    page: request.page,
    pageSize: MEMBERS_PAGE_SIZE,
  };
}

/**
 * Deletes a member's card for the owner or the operator, as the customer's own deletion does (deleteCard), inside the
 * café's withCafe: only a card of that café is found (row-level security), and one that is unknown, another café's or
 * already deleted answers the same NOT_FOUND. The row is locked first, so of two requests at once one deletes and
 * audits and the other finds nothing.
 */
async function deleteMember(trx: Transaction<Database>, cardId: string, by: CardDeleter): Promise<void> {
  const card = await trx.selectFrom("cards").select(["id", "cafe_id"]).where("id", "=", cardId).forUpdate().executeTakeFirst();
  if (card === undefined) {
    throw cardNotFound();
  }
  await deleteCard(trx, card, by);
}

/**
 * The Members page: the café's cards with their holders' names, numbers and emails, for the owner (`POST /members`) and
 * the operator (`POST /admin/cafes/:id/members`), never a device. Both see which numbers are disputed; only the owner clears one. POST, so what is searched stays out of addresses.
 */
export function membersRoutes(app: FastifyInstance, options: MembersRoutesOptions, done: (error?: Error) => void): void {
  const { db, secrets } = options;
  // A stolen session must not empty a café in seconds: at most this many deletions an hour, per owner and per operator
  // (in memory, like every limit: per server process). Every attempt counts once its ids are valid, also one for a card
  // that is not there, so the limit cannot be used to try card ids freely; a page that still lists a member deleted
  // elsewhere spends one of its 30, no more.
  const deletionsPerOwner = new RateLimiter(MEMBER_DELETIONS_PER_HOUR, 60 * 60 * 1000);
  const deletionsPerOperator = new RateLimiter(MEMBER_DELETIONS_PER_HOUR, 60 * 60 * 1000);

  function limitDeletions(limiter: RateLimiter, actorId: string, reply: FastifyReply): void {
    const wait = limiter.hit(actorId);
    if (wait > 0) {
      throw rateLimited(reply, wait);
    }
  }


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

  /**
   * The owner deletes a member: the card with its stamps, passes and feedback, and the phone number once no café has a
   * card or claim for it, for good (deleteMember). Audited as the owner's, with the card's id only. A second request,
   * or a page that still lists a card deleted meanwhile, gets NOT_FOUND and nothing else happens. The member's wallet
   * pass stays on their phone as it last was and no longer updates (no job is queued, as for the customer's own
   * deletion).
   */
  app.delete("/members/:id", { config: { access: "owner" } }, async (request, reply) => {
    const owner = ownerOf(request);
    const { id } = parseInput(cardParams, request.params);
    limitDeletions(deletionsPerOwner, owner.ownerId, reply);
    await withCafe(db, owner.cafeId, (trx) => deleteMember(trx, id, { actorType: "owner", actorId: owner.ownerId, source: "owner" }));
    request.log.info({ cafeId: owner.cafeId, ownerId: owner.ownerId }, "member deleted by the owner");
    return reply.code(204).send();
  });

  /** The operator deletes a member of the café in the path, as the owner does; a card of another café is NOT_FOUND. */
  app.delete("/admin/cafes/:id/members/:cardId", { config: { access: "operator" } }, async (request, reply) => {
    const operator = operatorOf(request);
    const { id, cardId } = parseInput(cafeCardParams, request.params);
    limitDeletions(deletionsPerOperator, operator.operatorId, reply);
    await withCafe(db, id, async (trx) => {
      if ((await trx.selectFrom("cafes").select("id").where("id", "=", id).executeTakeFirst()) === undefined) {
        throw new ApiError("NOT_FOUND", apiText("This café no longer exists. Reload the list."));
      }
      await deleteMember(trx, cardId, { actorType: "operator", actorId: operator.operatorId, source: "operator" });
    });
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "member deleted by the operator");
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
