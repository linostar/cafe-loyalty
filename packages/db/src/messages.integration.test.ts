import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setLookup, withCafe } from "./database.js";
import { loadCardMessage } from "./messages.js";
import { createTestDatabase, type TestDatabase } from "./testing/test-database.js";

let testDb: TestDatabase;
let admin: pg.Client;

beforeAll(async () => {
  testDb = await createTestDatabase();
  admin = new pg.Client({ connectionString: testDb.adminUrl });
  await admin.connect();
});

afterAll(async () => {
  await admin.end();
  await testDb.cleanup();
});

/** A café (one for each test, as a café has two messages for each day at most), and a card of it opted in to offers now. */
async function setUp(timeZone = "Asia/Beirut"): Promise<{ cafeId: string; cardId: string }> {
  const cafeId = randomUUID();
  const phoneLookup = createHash("sha256").update(randomBytes(32)).digest();
  const cardId = await withCafe(testDb.app.db, cafeId, async (trx) => {
    await trx.insertInto("cafes").values({ id: cafeId, name: "Café", time_zone: timeZone }).execute();
    await setLookup(trx, { secretHash: phoneLookup });
    const customer = await trx
      .insertInto("customers")
      .values({ phone_lookup: phoneLookup, phone_ciphertext: randomBytes(40), phone_key_id: "k1" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const card = await trx
      .insertInto("cards")
      .values({ cafe_id: cafeId, customer_id: customer.id, web_secret_hash: createHash("sha256").update(randomBytes(32)).digest(), privacy_accepted_at: new Date() })
      .returning("id")
      .executeTakeFirstOrThrow();
    return card.id;
  });
  await admin.query("UPDATE app.cards SET offers_opt_in_at = now() WHERE id = $1", [cardId]);
  return { cafeId, cardId };
}

/** An owner's message and the card's row for it; `createdAt` (an ISO time) is for the card's row, now when left out. */
async function addMessage(
  cafeId: string,
  cardId: string,
  body: string,
  sendDay: string,
  options: { notify?: boolean; createdAt?: string; slot?: number } = {},
): Promise<string> {
  const message = await admin.query<{ id: string }>("INSERT INTO app.cafe_messages (cafe_id, body, created_by, send_day, day_slot) VALUES ($1, $2, $3, $4, $5) RETURNING id", [
    cafeId,
    body,
    randomUUID(),
    sendDay,
    options.slot ?? 1,
  ]);
  const id = message.rows[0]?.id ?? "";
  await admin.query("INSERT INTO app.card_messages (cafe_id, message_id, card_id, notify, created_at) VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()))", [
    cafeId,
    id,
    cardId,
    options.notify ?? true,
    options.createdAt ?? null,
  ]);
  return id;
}

const load = (cafeId: string, cardId: string) => withCafe(testDb.app.db, cafeId, (trx) => loadCardMessage(trx, cardId));

describe("loadCardMessage", () => {
  it("shows an opted-in card its newest message, and notifies only on the day it was sent", async () => {
    const { cafeId, cardId } = await setUp();
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    await addMessage(cafeId, cardId, "Open late tonight", "2026-12-01", { createdAt: threeDaysAgo });
    const second = await addMessage(cafeId, cardId, "Closed on Friday", "2026-12-02");
    expect(await load(cafeId, cardId)).toMatchObject({ messageId: second, body: "Closed on Friday", mayNotify: true });
    await admin.query("UPDATE app.card_messages SET created_at = created_at - interval '2 days' WHERE message_id = $1", [second]);
    expect(await load(cafeId, cardId)).toMatchObject({ messageId: second, mayNotify: false });
  });

  it("does not notify when the row says so", async () => {
    const { cafeId, cardId } = await setUp();
    await addMessage(cafeId, cardId, "Closed on Friday", "2026-12-02", { notify: false });
    expect((await load(cafeId, cardId))?.mayNotify).toBe(false);
  });

  it("shows no message to a card that is not opted in, and no notification after offers are turned off and on again", async () => {
    const { cafeId, cardId } = await setUp();
    await addMessage(cafeId, cardId, "Closed on Friday", "2026-12-02");
    await admin.query("UPDATE app.cards SET offers_opt_in_at = NULL WHERE id = $1", [cardId]);
    expect(await load(cafeId, cardId)).toBeUndefined();
    await admin.query("UPDATE app.cards SET offers_opt_in_at = now() WHERE id = $1", [cardId]);
    expect(await load(cafeId, cardId)).toMatchObject({ body: "Closed on Friday", mayNotify: false });
  });

  it("shows nothing to an opted-in card that has no message", async () => {
    const { cafeId, cardId } = await setUp();
    expect(await load(cafeId, cardId)).toBeUndefined();
  });

  it("gives the send day in the café's time zone, not UTC's", async () => {
    // At 12:00 UTC it is already 02:00 of the next day at UTC+14.
    const { cafeId, cardId } = await setUp("Etc/GMT-14");
    await addMessage(cafeId, cardId, "Closed on Friday", "2026-12-11", { createdAt: "2026-12-10T12:00:00Z" });
    expect((await load(cafeId, cardId))?.sentDay).toBe("2026-12-11");
  });

  it("gives the send time only to a card's later message of the same café day, so the same text sent twice reads differently", async () => {
    // UTC+14: 09:59 UTC is 23:59 of December 10 there, 12:00 UTC is 02:00 and 14:30 UTC is 04:30 of December 11.
    const { cafeId, cardId } = await setUp("Etc/GMT-14");
    await addMessage(cafeId, cardId, "Fresh croissants", "2026-12-10", { createdAt: "2026-12-10T09:59:00Z" });
    expect(await load(cafeId, cardId)).toMatchObject({ sentDay: "2026-12-10", sentTime: null });
    // The first of its own day: the message a minute before midnight is another day's.
    await addMessage(cafeId, cardId, "Fresh croissants", "2026-12-11", { createdAt: "2026-12-10T12:00:00Z" });
    expect(await load(cafeId, cardId)).toMatchObject({ sentDay: "2026-12-11", sentTime: null });
    await addMessage(cafeId, cardId, "Fresh croissants", "2026-12-11", { createdAt: "2026-12-10T14:30:00Z", slot: 2 });
    expect(await load(cafeId, cardId)).toMatchObject({ sentDay: "2026-12-11", sentTime: "04:30" });
  });

  it("counts both hours of a midnight that a clock change repeats as the same day", async () => {
    // Havana's clocks go back from 01:00 to 00:00 on November 7, 2027: 04:15 and 05:15 UTC are both 00:15 there.
    const { cafeId, cardId } = await setUp("America/Havana");
    await addMessage(cafeId, cardId, "Fresh croissants", "2027-11-07", { createdAt: "2027-11-07T04:15:00Z" });
    await addMessage(cafeId, cardId, "Fresh croissants", "2027-11-07", { createdAt: "2027-11-07T05:15:00Z", slot: 2 });
    expect(await load(cafeId, cardId)).toMatchObject({ sentDay: "2027-11-07", sentTime: "00:15" });
  });
});

describe("cafe_messages", () => {
  it("takes two messages for a café's day and refuses a third, whatever the server checked", async () => {
    const { cafeId, cardId } = await setUp();
    await addMessage(cafeId, cardId, "One", "2026-12-11");
    await addMessage(cafeId, cardId, "Two", "2026-12-11", { slot: 2 });
    for (const slot of [1, 2]) {
      await expect(addMessage(cafeId, cardId, "Three", "2026-12-11", { slot })).rejects.toMatchObject({ constraint: "cafe_messages_send_day_slot_key" });
    }
    await expect(addMessage(cafeId, cardId, "Three", "2026-12-11", { slot: 3 })).rejects.toMatchObject({ constraint: "cafe_messages_day_slot_check" });
    // Another day and another café have places of their own.
    await addMessage(cafeId, cardId, "Tomorrow", "2026-12-12");
    const other = await setUp();
    await addMessage(other.cafeId, other.cardId, "One", "2026-12-11");
  });
});
