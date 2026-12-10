import { randomUUID } from "node:crypto";
import { MEMBERS_PAGE_SIZE, type MembersPage } from "@cafe-loyalty/shared";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { encryptCardEmails } from "./card-emails.js";
import { hashToken } from "./credentials.js";
import { emailLookup } from "./customer-crypto.js";
import { MEMBER_DELETIONS_PER_HOUR } from "./members-routes.js";
import { setOperatorPassword } from "./operators.js";
import { TEST_SECRETS, useApiHarness, withBearer, withCookie } from "./testing/api-harness.js";

const context = useApiHarness();
const { harness, signUp, pairDevice, issueCard } = context;

function operatorToken(response: LightMyRequestResponse): string {
  const match = /^__Host-cl_operator=([A-Za-z0-9_-]{43});/.exec(String(response.headers["set-cookie"]));
  if (match?.[1] === undefined) {
    throw new Error(`No operator cookie in the response (status ${String(response.statusCode)}).`);
  }
  return match[1];
}

/**
 * A card of `cafeId` with a holder's name, a number and an email, made `minutesAgo` ago under privacy notice `notice`.
 * The email as a release from before its encryption stored it (the clear value and its lookup).
 */
async function member(cafeId: string, fields: { name: string; phone: string; email: string; notice: 1 | 2; minutesAgo: number }): Promise<string> {
  const { cardId } = await issueCard(cafeId, { phone: fields.phone });
  await context.admin.query(
    `UPDATE app.cards SET holder_name = $2, email = $3, email_lookup = $6, privacy_notice_version = $4,
       created_at = now() - make_interval(mins => $5) WHERE id = $1`,
    [cardId, fields.name, fields.email, fields.notice, fields.minutesAgo, emailLookup(TEST_SECRETS, fields.email)],
  );
  return cardId;
}

// Customers are global and the database is shared by the file's tests: every member gets a number of its own.
let lastNumber = 0;
const newNumber = (prefix: "70" | "71" | "76"): string => {
  lastNumber += 1;
  return `+961${prefix}${String(lastNumber).padStart(6, "0")}`;
};
/** "+96170000123" as typed at a Lebanese counter: "70 000 123". */
const spaced = (e164: string): string => `${e164.slice(4, 6)} ${e164.slice(6, 9)} ${e164.slice(9)}`;

/** A café with an owner, a paired counter, a signed-in operator and three members: two on notice 2, one on notice 1. */
async function membersApp() {
  const h = await harness();
  const owner = await signUp(h.app);
  const device = await pairDevice(h.app, owner);
  const email = `operator-${randomUUID()}@example.com`;
  const { password } = await setOperatorPassword(context.testDb.migrator.db, email);
  const operator = operatorToken(await h.app.inject({ method: "POST", url: "/api/admin/login", payload: { email, password } }));
  const asOwner = (payload: Record<string, unknown>) => h.app.inject({ method: "POST", url: "/api/members", headers: withCookie(owner.session), payload });
  const asOperator = (cafeId: string, payload: Record<string, unknown>) =>
    h.app.inject({ method: "POST", url: `/api/admin/cafes/${cafeId}/members`, headers: { cookie: `__Host-cl_operator=${operator}` }, payload });
  const phones = { rana: newNumber("70"), omar: newNumber("71"), older: newNumber("76") };
  const rana = await member(owner.cafeId, { name: "Rana Haddad", phone: phones.rana, email: "rana@example.com", notice: 2, minutesAgo: 1 });
  const omar = await member(owner.cafeId, { name: "Omar Khoury", phone: phones.omar, email: "omar_k@example.com", notice: 2, minutesAgo: 2 });
  const older = await member(owner.cafeId, { name: "Layla Saad", phone: phones.older, email: "layla@example.com", notice: 1, minutesAgo: 3 });
  return { ...h, owner, device, operator, asOwner, asOperator, rana, omar, older, phones };
}

const pageOf = (response: LightMyRequestResponse): MembersPage => {
  expect(response.statusCode).toBe(200);
  return response.json<MembersPage>();
};

describe("the Members page", () => {
  it("lists the owner's members newest first, with the number and email only of holders who accepted notice 2", async () => {
    const app = await membersApp();
    const page = pageOf(await app.asOwner({ page: 1 }));
    expect(page).toMatchObject({ total: 3, query: "", page: 1, pageSize: MEMBERS_PAGE_SIZE });
    // The search it answers, as trimmed, so the page knows which request a result is for.
    expect(pageOf(await app.asOwner({ query: "  rana ", page: 1 })).query).toBe("rana");
    expect(page.items).toEqual([
      { cardId: app.rana, name: "Rana Haddad", phone: app.phones.rana, email: "rana@example.com", contactShared: true, stamps: 0, phoneDisputedAt: null, phoneWaiting: false, joinedAt: expect.any(String) as string },
      { cardId: app.omar, name: "Omar Khoury", phone: app.phones.omar, email: "omar_k@example.com", contactShared: true, stamps: 0, phoneDisputedAt: null, phoneWaiting: false, joinedAt: expect.any(String) as string },
      { cardId: app.older, name: "Layla Saad", phone: null, email: null, contactShared: false, stamps: 0, phoneDisputedAt: null, phoneWaiting: false, joinedAt: expect.any(String) as string },
    ]);
  });

  it("pages through the members, MEMBERS_PAGE_SIZE at a time", async () => {
    const app = await membersApp();
    await context.admin.query(
      `INSERT INTO app.cards (cafe_id, web_secret_hash, privacy_accepted_at, created_at)
       SELECT $1, decode(md5(random()::text) || md5(random()::text), 'hex'), now(), now() - make_interval(hours => n) FROM generate_series(1, $2) AS n`,
      [app.owner.cafeId, MEMBERS_PAGE_SIZE],
    );
    const first = pageOf(await app.asOwner({ page: 1 }));
    const second = pageOf(await app.asOwner({ page: 2 }));
    expect(first.total).toBe(MEMBERS_PAGE_SIZE + 3);
    expect(first.items).toHaveLength(MEMBERS_PAGE_SIZE);
    expect(second.items).toHaveLength(3);
    expect(new Set([...first.items, ...second.items].map((item) => item.cardId)).size).toBe(MEMBERS_PAGE_SIZE + 3);
    expect(pageOf(await app.asOwner({ page: 3 })).items).toEqual([]);
  });

  it("shows the address from the ciphertext, whatever the clear column holds", async () => {
    const app = await membersApp();
    const emails = async () => pageOf(await app.asOwner({ page: 1 })).items.map((item) => item.email);
    // Not yet encrypted: read from the clear value.
    expect(await emails()).toEqual(["rana@example.com", "omar_k@example.com", null]);
    await encryptCardEmails(context.testDb.app.db, TEST_SECRETS, { error: () => undefined });
    await context.admin.query("UPDATE app.cards SET email = 'decoy@example.org' WHERE cafe_id = $1", [app.owner.cafeId]);
    expect(await emails()).toEqual(["rana@example.com", "omar_k@example.com", null]);
    expect(pageOf(await app.asOperator(app.owner.cafeId, { page: 1 })).items.map((item) => item.email)).toEqual(["rana@example.com", "omar_k@example.com", null]);
    // The search matches the lookup, never the clear column.
    expect(pageOf(await app.asOwner({ query: "decoy@example.org", page: 1 })).items).toEqual([]);
    expect(pageOf(await app.asOwner({ query: "rana@example.com", page: 1 })).items.map((item) => item.cardId)).toEqual([app.rana]);
  });

  it("searches part of a name, a full email address and a full number, never the number or email of a notice 1 holder", async () => {
    const app = await membersApp();
    const found = async (query: string) => pageOf(await app.asOwner({ query, page: 1 })).items.map((item) => item.cardId);
    expect(await found("  rana ")).toEqual([app.rana]);
    expect(await found("KHOURY")).toEqual([app.omar]);
    expect(await found("layla")).toEqual([app.older]);
    // A full address, as typed (trimmed, any case); addresses are encrypted, so part of one finds nothing.
    expect(await found("  Omar_K@Example.com ")).toEqual([app.omar]);
    expect(await found("omar_k@")).toEqual([]);
    expect(await found("@example.com")).toEqual([]);
    expect(await found("omar_k@example.co")).toEqual([]);
    // Notice 1: its email and number are not searched, so a search cannot tell they are its holder's.
    expect(await found("layla@example.com")).toEqual([]);
    expect(await found(`+961 ${spaced(app.phones.older)}`)).toEqual([]);
    expect(await found(spaced(app.phones.rana))).toEqual([app.rana]);
    expect(await found(`00${app.phones.omar.slice(1)}`)).toEqual([app.omar]);
    // A partial number is no phone number: it is searched as text, and no name or email holds it.
    expect(await found(app.phones.rana.slice(-5))).toEqual([]);
    // %, _ and \ are themselves, never patterns.
    expect(await found("%")).toEqual([]);
    expect(await found("r_na")).toEqual([]);
  });

  it("shows the operator any café's members, answers NOT_FOUND for no café, and audits every view without its query", async () => {
    const app = await membersApp();
    expect(pageOf(await app.asOperator(app.owner.cafeId, { query: "rana", page: 1 })).items.map((item) => item.phone)).toEqual([app.phones.rana]);
    const missing = await app.asOperator(randomUUID(), { page: 1 });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: "NOT_FOUND" });
    pageOf(await app.asOwner({ query: "Omar Khoury", page: 1 }));
    const { rows } = await context.admin.query<{ actor_type: string; changes: Record<string, unknown> }>(
      "SELECT actor_type, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'members.viewed' ORDER BY id",
      [app.owner.cafeId],
    );
    expect(rows).toEqual([
      { actor_type: "operator", changes: { page: 1, searched: true } },
      { actor_type: "owner", changes: { page: 1, searched: true } },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/rana|omar|khoury/i);
  });

  it("marks a disputed number for the owner and the operator, and lets only the café's owner confirm it", async () => {
    const app = await membersApp();
    // As a second signup with Rana's number leaves her card (customer-pages.ts; stamping.integration.test.ts).
    await context.admin.query("UPDATE app.cards SET phone_disputed_at = now() WHERE id = $1", [app.rana]);
    const disputed = (page: MembersPage) => page.items.map((item) => [item.cardId, item.phoneDisputedAt === null] as const);
    const marked = [[app.rana, false], [app.omar, true], [app.older, true]];
    expect(disputed(pageOf(await app.asOwner({ page: 1 })))).toEqual(marked);
    expect(disputed(pageOf(await app.asOperator(app.owner.cafeId, { page: 1 })))).toEqual(marked);

    // The dispute as the list names it, which the request carries.
    const seen = pageOf(await app.asOwner({ page: 1 })).items.find((item) => item.cardId === app.rana)?.phoneDisputedAt ?? "missing";
    const clear = (cardId: string, headers: Record<string, string>, phoneDisputedAt: string = seen) =>
      app.app.inject({ method: "POST", url: `/api/members/${cardId}/phone-dispute/clear`, headers, payload: { phoneDisputedAt } });
    // Not a device, not the operator (an owner route does not take their cookie), not another café's owner.
    expect((await clear(app.rana, withBearer(app.device.accessToken))).statusCode).toBe(403);
    expect((await clear(app.rana, { cookie: `__Host-cl_operator=${app.operator}` })).statusCode).toBe(401);
    const other = await signUp(app.app);
    const theirs = await clear(app.rana, withCookie(other.session));
    expect(theirs.statusCode).toBe(404);
    expect(theirs.json()).toMatchObject({ code: "NOT_FOUND" });
    expect((await clear(randomUUID(), withCookie(app.owner.session))).statusCode).toBe(404);
    expect((await clear("not-an-id", withCookie(app.owner.session))).statusCode).toBe(400);
    expect(disputed(pageOf(await app.asOwner({ page: 1 })))).toEqual(marked);

    // The owner: once changes it, again (or for a card that is not disputed) changes nothing and answers the same.
    for (const cardId of [app.rana, app.rana, app.omar]) {
      const cleared = await clear(cardId, withCookie(app.owner.session));
      expect(cleared.statusCode).toBe(204);
      expect(cleared.body).toBe("");
    }
    expect(disputed(pageOf(await app.asOwner({ page: 1 }))).every(([, clear]) => clear)).toBe(true);
    const { rows } = await context.admin.query("SELECT actor_type, actor_id, entity_type, entity_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'card.phone_dispute_cleared'", [app.owner.cafeId]);
    expect(rows).toEqual([{ actor_type: "owner", actor_id: app.owner.ownerId, entity_type: "card", entity_id: app.rana, changes: {} }]);
    const { rows: elsewhere } = await context.admin.query("SELECT 1 FROM app.audit_log WHERE cafe_id = $1 AND action = 'card.phone_dispute_cleared'", [other.cafeId]);
    expect(elsewhere).toEqual([]);
  });

  it("clears only the dispute the owner saw: one made since answers a conflict and stays, and a request that names none is refused", async () => {
    const app = await membersApp();
    const disputedAt = async () => pageOf(await app.asOwner({ page: 1 })).items.find((item) => item.cardId === app.rana)?.phoneDisputedAt ?? null;
    const clear = (payload: Record<string, unknown>) => app.app.inject({ method: "POST", url: `/api/members/${app.rana}/phone-dispute/clear`, headers: withCookie(app.owner.session), payload });
    const audits = async () => (await context.admin.query("SELECT 1 FROM app.audit_log WHERE cafe_id = $1 AND action = 'card.phone_dispute_cleared'", [app.owner.cafeId])).rowCount;
    // Times with microseconds, as the database's clock gives them: the list names each to the millisecond, and the
    // request matches the stored one all the same (also just under a full second, where rounding would name the next).
    for (const stored of ["2026-11-20 09:00:00.123456+00", "2026-11-20 09:00:00.999999+00", "2026-11-20 09:00:00.001005+00"]) {
      await context.admin.query("UPDATE app.cards SET phone_disputed_at = $2 WHERE id = $1", [app.rana, stored]);
      const seen = await disputedAt();
      expect(seen).toBe(`2026-11-20T09:00:00.${stored.slice(20, 23)}Z`);
      expect((await clear({ phoneDisputedAt: seen })).statusCode).toBe(204);
      expect(await disputedAt()).toBeNull();
    }
    expect(await audits()).toBe(3);

    // One tab shows the first dispute; it was cleared elsewhere and someone signed up with the number again since.
    await context.admin.query("UPDATE app.cards SET phone_disputed_at = now() - interval '1 hour' WHERE id = $1", [app.rana]);
    const first = await disputedAt();
    await context.admin.query("UPDATE app.cards SET phone_disputed_at = now() WHERE id = $1", [app.rana]);
    const second = await disputedAt();
    const stale = await clear({ phoneDisputedAt: first });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({
      code: "CONFLICT",
      message: "This number was disputed again after this page was loaded. Check the list, then confirm the number again if it is still this customer's.",
      retryable: false,
    });
    expect(await disputedAt()).toBe(second);
    expect(await audits()).toBe(3);
    // A page from before the request named a dispute, or a value that is no time: refused, and nothing is cleared.
    for (const payload of [{}, { phoneDisputedAt: null }, { phoneDisputedAt: "yesterday" }]) {
      const refused = await clear(payload);
      expect(refused.statusCode).toBe(400);
      // The instruction is the message itself, which is all an older page shows.
      expect(refused.json()).toEqual({
        code: "VALIDATION_FAILED",
        message: "Reload the page, then confirm the number again.",
        retryable: false,
        details: [{ path: "phoneDisputedAt", issue: "Reload the page, then confirm the number again." }],
      });
    }
    // A well-formed time that PostgreSQL cannot read (year 0) matches no dispute: a conflict, not a server error.
    expect((await clear({ phoneDisputedAt: "0000-01-01T00:00:00Z" })).statusCode).toBe(409);
    expect(await disputedAt()).toBe(second);
    // Seen and confirmed knowingly, the newer one clears.
    expect((await clear({ phoneDisputedAt: second })).statusCode).toBe(204);
    expect(await disputedAt()).toBeNull();
    expect(await audits()).toBe(4);
  });

  it("lets the owner and the operator delete a member for good, as the customer's own deletion does, each under their own name", async () => {
    const app = await membersApp();
    const other = await signUp(app.app);
    const exists = async (table: "cards" | "customers" | "apple_passes" | "google_passes", column: string, id: string) =>
      (await context.admin.query(`SELECT 1 FROM app.${table} WHERE ${column} = $1`, [id])).rowCount;
    const customerOf = async (cardId: string) => (await context.admin.query<{ customer_id: string }>("SELECT customer_id FROM app.cards WHERE id = $1", [cardId])).rows[0]?.customer_id ?? "missing";
    const audits = async (cafeId: string) =>
      (
        await context.admin.query<{ actor_type: string; actor_id: string | null; entity_type: string; entity_id: string; changes: Record<string, unknown> }>(
          "SELECT actor_type, actor_id, entity_type, entity_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'card.deleted' ORDER BY id",
          [cafeId],
        )
      ).rows;
    const asOwner = (cardId: string, session = app.owner.session) => app.app.inject({ method: "DELETE", url: `/api/members/${cardId}`, headers: withCookie(session), payload: {} });
    const asOperator = (cafeId: string, cardId: string) =>
      app.app.inject({ method: "DELETE", url: `/api/admin/cafes/${cafeId}/members/${cardId}`, headers: { cookie: `__Host-cl_operator=${app.operator}` }, payload: {} });

    // A member with an Apple and a Google pass, whose number also has a card at another café.
    const card = await issueCard(app.owner.cafeId, { phone: newNumber("70") });
    expect((await app.app.inject({ method: "GET", url: `/c/${card.webSecret}/apple-pass` })).statusCode).toBe(200);
    expect((await app.app.inject({ method: "GET", url: `/c/${card.webSecret}/google-pass?lang=en` })).statusCode).toBe(303);
    expect([await exists("apple_passes", "card_id", card.cardId), await exists("google_passes", "card_id", card.cardId)]).toEqual([1, 1]);
    const shared = await customerOf(card.cardId);
    await context.admin.query("INSERT INTO app.cards (cafe_id, customer_id, web_secret_hash, privacy_accepted_at) VALUES ($1, $2, decode(md5(random()::text) || md5(random()::text), 'hex'), now())", [other.cafeId, shared]);

    // Not a device, not another café's owner (the same answer as for a card that does not exist), not a bad id.
    expect((await app.app.inject({ method: "DELETE", url: `/api/members/${card.cardId}`, headers: withBearer(app.device.accessToken), payload: {} })).statusCode).toBe(403);
    const theirs = await asOwner(card.cardId, other.session);
    expect(theirs.statusCode).toBe(404);
    expect(theirs.json()).toEqual((await asOwner(randomUUID())).json());
    expect((await asOwner("not-an-id")).statusCode).toBe(400);
    // The operator: only a card of the café in the address, and only a café that exists.
    expect((await asOperator(other.cafeId, card.cardId)).statusCode).toBe(404);
    expect((await asOperator(randomUUID(), card.cardId)).statusCode).toBe(404);
    expect(await exists("cards", "id", card.cardId)).toBe(1);
    expect(await audits(app.owner.cafeId)).toEqual([]);

    // The owner deletes it: the card and its passes go; the number stays, for the other café's card.
    const deleted = await asOwner(card.cardId);
    expect(deleted.statusCode).toBe(204);
    expect(deleted.body).toBe("");
    expect([await exists("cards", "id", card.cardId), await exists("apple_passes", "card_id", card.cardId), await exists("google_passes", "card_id", card.cardId)]).toEqual([0, 0, 0]);
    expect(await exists("customers", "id", shared)).toBe(1);
    expect(pageOf(await app.asOwner({ page: 1 })).items.map((item) => item.cardId)).not.toContain(card.cardId);
    // Again (another tab that still lists it): not found, and nothing more is written.
    expect((await asOwner(card.cardId)).statusCode).toBe(404);
    expect((await asOperator(app.owner.cafeId, card.cardId)).statusCode).toBe(404);
    expect(await audits(app.owner.cafeId)).toEqual([{ actor_type: "owner", actor_id: app.owner.ownerId, entity_type: "card", entity_id: card.cardId, changes: { source: "owner" } }]);

    // The operator deletes a member whose number has no other card: the number goes with it.
    const last = await customerOf(app.rana);
    expect((await asOperator(app.owner.cafeId, app.rana)).statusCode).toBe(204);
    expect([await exists("cards", "id", app.rana), await exists("customers", "id", last)]).toEqual([0, 0]);
    const rows = await audits(app.owner.cafeId);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ actor_type: "operator", entity_type: "card", entity_id: app.rana, changes: { source: "operator" } });
    expect(rows[1]?.actor_id).not.toBeNull();
    expect(rows[1]?.actor_id).not.toBe(app.owner.ownerId);
    // No name, number or address in what the audit keeps.
    expect(JSON.stringify(rows)).not.toMatch(/rana|example\.com|\+961/i);
    expect(await audits(other.cafeId)).toEqual([]);
  });

  it("lets an owner, and an operator, delete at most 30 members an hour, counting every attempt", async () => {
    const app = await membersApp();
    const asOwner = (cardId: string) => app.app.inject({ method: "DELETE", url: `/api/members/${cardId}`, headers: withCookie(app.owner.session), payload: {} });
    const asOperator = (cardId: string) =>
      app.app.inject({ method: "DELETE", url: `/api/admin/cafes/${app.owner.cafeId}/members/${cardId}`, headers: { cookie: `__Host-cl_operator=${app.operator}` }, payload: {} });
    const exists = async (cardId: string) => (await context.admin.query("SELECT 1 FROM app.cards WHERE id = $1", [cardId])).rowCount;
    for (const [attempt, member] of [
      [asOwner, app.rana],
      [asOperator, app.omar],
    ] as const) {
      // An id that is no id is refused before it counts.
      expect((await attempt("not-an-id")).statusCode).toBe(400);
      // 30 attempts, here for cards that do not exist: each counts, so the limit cannot be used to try ids.
      for (let tries = 1; tries <= MEMBER_DELETIONS_PER_HOUR; tries += 1) {
        expect((await attempt(randomUUID())).statusCode).toBe(404);
      }
      const refused = await attempt(member);
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toMatchObject({ code: "RATE_LIMITED", retryable: true });
      expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
      expect(await exists(member)).toBe(1);
    }
    // Each has their own budget: the owner's does not use up the operator's (checked above, in that order), and nothing
    // was deleted or audited.
    expect((await context.admin.query("SELECT 1 FROM app.audit_log WHERE cafe_id = $1 AND action = 'card.deleted'", [app.owner.cafeId])).rowCount).toBe(0);
  });

  it("refuses a counter device, keeps other cafés' members out, and refuses a bad page or query", async () => {
    const app = await membersApp();
    const device = await app.app.inject({ method: "POST", url: "/api/members", headers: withBearer(app.device.accessToken), payload: { page: 1 } });
    expect(device.statusCode).toBe(403);
    const other = await signUp(app.app);
    await member(other.cafeId, { name: "Rana Other", phone: newNumber("70"), email: "other@example.com", notice: 2, minutesAgo: 1 });
    const theirs = await app.app.inject({ method: "POST", url: "/api/members", headers: withCookie(other.session), payload: { query: "rana", page: 1 } });
    expect(pageOf(theirs).items.map((item) => item.name)).toEqual(["Rana Other"]);
    expect(pageOf(await app.asOwner({ query: "Rana Other", page: 1 })).items).toEqual([]);
    expect((await app.asOwner({ page: 0 })).statusCode).toBe(400);
    expect((await app.asOwner({ page: 1.5 })).statusCode).toBe(400);
    expect((await app.asOwner({ query: "x".repeat(255), page: 1 })).statusCode).toBe(400);
  });
});

describe("a card that waits for a number another card here uses", () => {
  type App = Awaited<ReturnType<typeof membersApp>>;
  interface Card {
    cardId: string;
    secret: string;
  }
  const formBody = (fields: Record<string, string>) => ({ headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(fields).toString() });

  /** A signup on the café's page, as a customer makes it: the card it made, found by the secret in the redirect. */
  async function join(app: App, phone: string, notice: "1" | "2" = "2"): Promise<Card> {
    const link = await app.app.inject({ method: "GET", url: "/api/cafe/join", headers: withCookie(app.owner.session) });
    const code = /\/join\/([0-9a-f]{32})$/.exec(link.json<{ joinUrl: string }>().joinUrl)?.[1] ?? "missing";
    const response = await app.app.inject({ method: "POST", url: `/join/${code}`, ...formBody({ name: "Waiting Test", phone: spaced(phone), privacy: "yes", notice, lang: "en" }) });
    expect(response.statusCode).toBe(303);
    const secret = /^\/c\/([A-Za-z0-9_-]{43})\?/.exec(String(response.headers.location))?.[1] ?? "missing";
    const { rows } = await context.admin.query<{ id: string }>("SELECT id FROM app.cards WHERE web_secret_hash = $1", [hashToken(secret)]);
    return { cardId: rows[0]?.id ?? "missing", secret };
  }

  const state = async (cardId: string) =>
    (await context.admin.query<{ customer_id: string | null; claimed_customer_id: string | null; phone_disputed_at: Date | null }>("SELECT customer_id, claimed_customer_id, phone_disputed_at FROM app.cards WHERE id = $1", [cardId])).rows[0];
  const listed = async (app: App, cardId: string) => pageOf(await app.asOwner({ page: 1 })).items.find((item) => item.cardId === cardId);
  const customerExists = async (customerId: string | null | undefined) => (await context.admin.query("SELECT 1 FROM app.customers WHERE id = $1", [customerId])).rowCount === 1;
  const linkedAudits = async (cafeId: string) =>
    (await context.admin.query<{ entity_id: string }>("SELECT actor_type, actor_id, entity_type, entity_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'card.phone_linked' ORDER BY id", [cafeId])).rows;
  const deleteAsOwner = (app: App, cardId: string) => app.app.inject({ method: "DELETE", url: `/api/members/${cardId}`, headers: withCookie(app.owner.session), payload: {} });
  const deleteAsCustomer = (app: App, secret: string) => app.app.inject({ method: "POST", url: `/c/${secret}/delete`, ...formBody({ confirm: "yes", lang: "en" }) });

  it("is stored by the second signup with a taken number, and listed as waiting, with no number, while the number's card shows its number", async () => {
    const app = await membersApp();
    const phone = newNumber("70");
    const first = await join(app, phone);
    const second = await join(app, phone);
    const customerId = (await state(first.cardId))?.customer_id;
    expect(customerId).toEqual(expect.any(String));
    expect(await state(second.cardId)).toMatchObject({ customer_id: null, claimed_customer_id: customerId });
    expect(await state(first.cardId)).toMatchObject({ claimed_customer_id: null });
    expect(await listed(app, second.cardId)).toMatchObject({ phone: null, phoneWaiting: true });
    expect(await listed(app, first.cardId)).toMatchObject({ phone, phoneWaiting: false, phoneDisputedAt: expect.any(String) as string });
    // The operator's page lists it the same way.
    const operatorItems = pageOf(await app.asOperator(app.owner.cafeId, { page: 1 })).items;
    expect(operatorItems.find((item) => item.cardId === second.cardId)).toMatchObject({ phone: null, phoneWaiting: true });
    // A card has a number or a claim, never both.
    await expect(context.admin.query("UPDATE app.cards SET claimed_customer_id = $2 WHERE id = $1", [first.cardId, customerId])).rejects.toMatchObject({ code: "23514" });
  });

  it.each([
    ["the owner deletes the number's card", (app: App, card: Card) => deleteAsOwner(app, card.cardId)],
    ["the customer deletes their own card", (app: App, card: Card) => deleteAsCustomer(app, card.secret)],
  ] as const)("gives the number to the waiting card when %s, and audits it without personal data", async (_name, remove) => {
    const app = await membersApp();
    const phone = newNumber("70");
    const first = await join(app, phone);
    const waiting = await join(app, phone);
    const customerId = (await state(first.cardId))?.customer_id;
    expect((await remove(app, first)).statusCode).toBeLessThan(300);
    expect(await state(first.cardId)).toBeUndefined();
    expect(await state(waiting.cardId)).toEqual({ customer_id: customerId, claimed_customer_id: null, phone_disputed_at: null });
    expect(await listed(app, waiting.cardId)).toMatchObject({ phone, phoneWaiting: false, phoneDisputedAt: null });
    expect(await customerExists(customerId)).toBe(true);
    const audits = await linkedAudits(app.owner.cafeId);
    expect(audits).toEqual([{ actor_type: "system", actor_id: null, entity_type: "card", entity_id: waiting.cardId, changes: { source: "card_deleted" } }]);
    expect(JSON.stringify(audits)).not.toMatch(/\+961|Waiting Test/);
  });

  it("gives the number to the oldest of two waiting cards, marks it disputed, and leaves the other waiting", async () => {
    const app = await membersApp();
    const phone = newNumber("71");
    const first = await join(app, phone);
    const older = await join(app, phone);
    const newer = await join(app, phone);
    const customerId = (await state(first.cardId))?.customer_id;
    expect((await deleteAsOwner(app, first.cardId)).statusCode).toBe(204);
    expect(await state(older.cardId)).toMatchObject({ customer_id: customerId, claimed_customer_id: null, phone_disputed_at: expect.any(Date) as Date });
    expect(await state(newer.cardId)).toEqual({ customer_id: null, claimed_customer_id: customerId, phone_disputed_at: null });
    expect(await listed(app, older.cardId)).toMatchObject({ phone, phoneWaiting: false, phoneDisputedAt: expect.any(String) as string });
    expect(await listed(app, newer.cardId)).toMatchObject({ phone: null, phoneWaiting: true });
    // The number's new card goes too: the last waiting card takes it, with no dispute left.
    expect((await deleteAsOwner(app, older.cardId)).statusCode).toBe(204);
    expect(await state(newer.cardId)).toEqual({ customer_id: customerId, claimed_customer_id: null, phone_disputed_at: null });
    expect((await linkedAudits(app.owner.cafeId)).map((row) => row.entity_id)).toEqual([older.cardId, newer.cardId]);
  });

  it("keeps the number while the number's card remains when a waiting card is deleted, and deletes it with the last card or claim", async () => {
    const app = await membersApp();
    const phone = newNumber("76");
    const first = await join(app, phone);
    const waiting = await join(app, phone);
    const customerId = (await state(first.cardId))?.customer_id;
    expect((await deleteAsOwner(app, waiting.cardId)).statusCode).toBe(204);
    expect(await customerExists(customerId)).toBe(true);
    expect(await state(first.cardId)).toMatchObject({ customer_id: customerId });
    expect((await deleteAsOwner(app, first.cardId)).statusCode).toBe(204);
    expect(await customerExists(customerId)).toBe(false);

    // A claim alone keeps the number (the number's card deleted outside the app, here), and the waiting card's deletion removes it.
    const otherPhone = newNumber("76");
    const lost = await join(app, otherPhone);
    const alone = await join(app, otherPhone);
    const otherCustomer = (await state(lost.cardId))?.customer_id;
    await context.admin.query("DELETE FROM app.cards WHERE id = $1", [lost.cardId]);
    expect(await customerExists(otherCustomer)).toBe(true);
    await expect(context.admin.query("DELETE FROM app.customers WHERE id = $1", [otherCustomer])).rejects.toMatchObject({ code: "23001" });
    expect((await deleteAsOwner(app, alone.cardId)).statusCode).toBe(204);
    expect(await customerExists(otherCustomer)).toBe(false);
  });

  it("is not shown as waiting for a holder who accepted notice 1, whose number the café is not told about", async () => {
    const app = await membersApp();
    const phone = newNumber("70");
    await join(app, phone);
    const holder = await join(app, phone, "1");
    expect(await state(holder.cardId)).toMatchObject({ customer_id: null, claimed_customer_id: expect.any(String) as string });
    expect(await listed(app, holder.cardId)).toMatchObject({ phone: null, phoneWaiting: false, contactShared: false });
  });
});
