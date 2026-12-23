import { randomUUID } from "node:crypto";
import { MESSAGES_QUEUE } from "@cafe-loyalty/db";
import type { NotificationsPage } from "@cafe-loyalty/shared";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { useApiHarness, withBearer, withCookie } from "./testing/api-harness.js";

const context = useApiHarness();
const { harness, signUp, pairDevice, issueCard } = context;

/** A fixed-offset zone in which the local hour is `hour` now (POSIX signs: Etc/GMT-3 is UTC+3). */
const zoneAtHour = (hour: number): string => {
  const offset = ((hour - new Date().getUTCHours() + 36) % 24) - 12;
  return offset === 0 ? "UTC" : offset > 0 ? `Etc/GMT-${String(offset)}` : `Etc/GMT+${String(-offset)}`;
};

/**
 * A café with an owner whose local time is `hour`:00 now (12 by default: far from midnight, so the café's date does not
 * turn during a test, whatever hour CI runs at). `jobs: null` builds the server without a job queue.
 */
async function notificationsApp(hour = 12, overrides: { jobs?: null } = {}) {
  const h = await harness(overrides);
  const owner = await signUp(h.app);
  await setHour(owner.cafeId, hour);
  const get = (url = "/api/notifications") => h.app.inject({ method: "GET", url, headers: withCookie(owner.session) });
  const post = (url: string, payload: Record<string, unknown>) => h.app.inject({ method: "POST", url, headers: withCookie(owner.session), payload });
  return { ...h, owner, get, post };
}

async function setHour(cafeId: string, hour: number): Promise<void> {
  await context.admin.query("UPDATE app.cafes SET time_zone = $2 WHERE id = $1", [cafeId, zoneAtHour(hour)]);
}

/** The café's local date `plusDays` from today, as PostgreSQL sees it in the café's time zone (never JavaScript's UTC date). */
async function localDate(cafeId: string, plusDays = 0): Promise<string> {
  const { rows } = await context.admin.query<{ day: string }>("SELECT to_char((now() AT TIME ZONE time_zone)::date + $2::int, 'YYYY-MM-DD') AS day FROM app.cafes WHERE id = $1", [cafeId, plusDays]);
  return rows[0]?.day ?? "missing";
}

/** The café's next local midnight (00:00 of its next date), as an ISO string. */
async function nextMidnight(cafeId: string): Promise<string> {
  const { rows } = await context.admin.query<{ at: Date }>(
    "SELECT (date_trunc('day', now() AT TIME ZONE time_zone) + interval '1 day') AT TIME ZONE time_zone AS at FROM app.cafes WHERE id = $1",
    [cafeId],
  );
  return rows[0]?.at.toISOString() ?? "missing";
}

/** The jobs queued on the worker's messages queue for the café. */
async function messageJobs(cafeId: string): Promise<number> {
  const { rows } = await context.admin.query<{ count: string }>("SELECT count(*) AS count FROM pgboss.job WHERE name = $1 AND data->>'cafeId' = $2", [MESSAGES_QUEUE, cafeId]);
  return Number(rows[0]?.count);
}

/** The café's messages are sent, as the worker marks them once every card has them. */
async function finishAll(cafeId: string): Promise<void> {
  await context.admin.query("UPDATE app.cafe_messages SET finished_at = now(), recipients = 0, notified = 0 WHERE cafe_id = $1 AND finished_at IS NULL", [cafeId]);
}

/** The café's messages, newest first. */
async function storedMessages(cafeId: string) {
  const { rows } = await context.admin.query<{ id: string; body: string; send_day: string; resent_from: string | null; created_by: string }>(
    "SELECT id, body, to_char(send_day, 'YYYY-MM-DD') AS send_day, resent_from, created_by FROM app.cafe_messages WHERE cafe_id = $1 ORDER BY created_at DESC, id",
    [cafeId],
  );
  return rows;
}

async function auditRows(cafeId: string) {
  const { rows } = await context.admin.query<{ entity_type: string; entity_id: string; actor_type: string; actor_id: string; changes: Record<string, unknown> }>(
    "SELECT entity_type, entity_id, actor_type, actor_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'notification.sent' ORDER BY id",
    [cafeId],
  );
  return rows;
}

const FULL = "You already sent 2 messages for that day. You can send up to 2 messages a day.";
const GOING_OUT = "Your last message is still going out. You can send the next one once it is sent.";

const pageOf = (response: LightMyRequestResponse) => response.json<NotificationsPage>();

describe("push notifications (owner messages)", () => {
  it("stores a message for today, queues one job to send it at once, lists it as waiting and audits it without the text", async () => {
    const { owner, post } = await notificationsApp();
    const response = await post("/api/notifications", { text: "  Closed on Friday  " });
    expect(response.statusCode).toBe(201);
    // Committed with the message: the worker sends it at once.
    expect(await messageJobs(owner.cafeId)).toBe(1);
    expect(response.json()).toMatchObject({
      items: [{ text: "Closed on Friday", state: "waiting", sentAt: null, recipients: null, notified: null }],
      total: 1,
      page: 1,
      pageSize: 20,
      // Not the day's last one: the next waits for this one, not for a time.
      blocked: "sent_for_day",
      nextSendAt: null,
    });
    const today = await localDate(owner.cafeId);
    const stored = await storedMessages(owner.cafeId);
    expect(stored).toEqual([{ id: pageOf(response).items[0]?.id, body: "Closed on Friday", send_day: today, resent_from: null, created_by: owner.ownerId }]);
    expect(pageOf(response).items[0]?.sendDay).toBe(today);
    const audits = await auditRows(owner.cafeId);
    expect(audits).toEqual([{ entity_type: "cafe_message", entity_id: stored[0]?.id, actor_type: "owner", actor_id: owner.ownerId, changes: { sendDay: today } }]);
    expect(JSON.stringify(audits[0]?.changes)).not.toContain("Closed on Friday");
  });

  it("stores two messages sent at 21:00 café time for today, the second once the first is sent, and refuses a third that day without queuing a job", async () => {
    const { owner, post } = await notificationsApp(21);
    const first = await post("/api/notifications", { text: "Evening news" });
    expect(first.statusCode).toBe(201);
    const today = await localDate(owner.cafeId);
    expect(pageOf(first)).toMatchObject({ total: 1, items: [{ text: "Evening news", sendDay: today }], blocked: "sent_for_day", nextSendAt: null });
    expect(await storedMessages(owner.cafeId)).toMatchObject([{ body: "Evening news", send_day: today }]);
    expect(await messageJobs(owner.cafeId)).toBe(1);
    // Before the worker has sent it: the next one would take its place on the passes.
    const early = await post("/api/notifications", { text: "Too soon" });
    expect(early.statusCode).toBe(409);
    expect(early.json()).toMatchObject({ code: "CONFLICT", message: GOING_OUT });
    await finishAll(owner.cafeId);
    const second = await post("/api/notifications", { text: "Last orders" });
    expect(second.statusCode).toBe(201);
    expect(pageOf(second)).toMatchObject({
      total: 2,
      items: [
        { text: "Last orders", sendDay: today, state: "waiting" },
        { text: "Evening news", sendDay: today, state: "sent" },
      ],
      blocked: "sent_for_day",
      nextSendAt: await nextMidnight(owner.cafeId),
    });
    expect(await messageJobs(owner.cafeId)).toBe(2);
    await finishAll(owner.cafeId);
    const third = await post("/api/notifications", { text: "One too many" });
    expect(third.statusCode).toBe(409);
    expect(third.json()).toMatchObject({ code: "CONFLICT", message: FULL });
    expect(await storedMessages(owner.cafeId)).toHaveLength(2);
    // The refused sends rolled back: no jobs of their own.
    expect(await messageJobs(owner.cafeId)).toBe(2);
  });

  it("stores the message without a job when the server has no job queue, for the worker's 5-minute run to send", async () => {
    const { owner, post } = await notificationsApp(12, { jobs: null });
    expect((await post("/api/notifications", { text: "Closed on Friday" })).statusCode).toBe(201);
    expect(await storedMessages(owner.cafeId)).toHaveLength(1);
    expect(await messageJobs(owner.cafeId)).toBe(0);
  });

  it("saves one of two messages that arrive together, for the day's first place and again for its last", async () => {
    const { owner, post } = await notificationsApp();
    for (const [saved, refusal] of [
      [1, GOING_OUT],
      [2, FULL],
    ] as const) {
      const [first, second] = await Promise.all([post("/api/notifications", { text: "One" }), post("/api/notifications", { text: "Two" })]);
      expect([first.statusCode, second.statusCode].sort()).toEqual([201, 409]);
      expect((first.statusCode === 409 ? first : second).json()).toMatchObject({ code: "CONFLICT", message: refusal });
      expect(await storedMessages(owner.cafeId)).toHaveLength(saved);
      expect(await auditRows(owner.cafeId)).toHaveLength(saved);
      expect(await messageJobs(owner.cafeId)).toBe(saved);
      await finishAll(owner.cafeId);
    }
  });

  it("counts the messages of the café's own day: yesterday's two leave room for two today", async () => {
    // 01:00 in the café: for most of the world's clocks, UTC's among them for half the day, it is still yesterday.
    const { owner, post, get } = await notificationsApp(1);
    for (const text of ["One", "Two"]) {
      expect((await post("/api/notifications", { text })).statusCode).toBe(201);
      await finishAll(owner.cafeId);
    }
    expect(await get().then(pageOf)).toMatchObject({ blocked: "sent_for_day", nextSendAt: await nextMidnight(owner.cafeId) });
    await context.admin.query("UPDATE app.cafe_messages SET send_day = send_day - 1 WHERE cafe_id = $1", [owner.cafeId]);
    expect(await get().then(pageOf)).toMatchObject({ blocked: "none", nextSendAt: null });
    for (const text of ["Three", "Four"]) {
      expect((await post("/api/notifications", { text })).statusCode).toBe(201);
      await finishAll(owner.cafeId);
    }
    expect((await post("/api/notifications", { text: "Five" })).json()).toMatchObject({ code: "CONFLICT", message: FULL });
  });

  it("sends today's first message again as the day's second, and then no more", async () => {
    const { owner, post } = await notificationsApp();
    const sourceId = pageOf(await post("/api/notifications", { text: "Closed on Friday" })).items[0]?.id ?? "missing";
    await finishAll(owner.cafeId);
    const again = await post(`/api/notifications/${sourceId}/resend`, {});
    expect(again.statusCode).toBe(201);
    expect(await storedMessages(owner.cafeId)).toMatchObject([{ body: "Closed on Friday", resent_from: sourceId }, { id: sourceId }]);
    await finishAll(owner.cafeId);
    expect((await post(`/api/notifications/${sourceId}/resend`, {})).json()).toMatchObject({ code: "CONFLICT", message: FULL });
  });

  it("refuses a suspended café with CONFLICT and says so in the list", async () => {
    const { owner, post, get } = await notificationsApp();
    await context.admin.query("UPDATE app.cafes SET plan = 'suspended' WHERE id = $1", [owner.cafeId]);
    const response = await post("/api/notifications", { text: "Hello" });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "CONFLICT", message: "Your café's plan is suspended. You cannot send messages." });
    expect(await storedMessages(owner.cafeId)).toEqual([]);
    expect(await messageJobs(owner.cafeId)).toBe(0);
    expect((await get()).json()).toMatchObject({ blocked: "suspended", nextSendAt: null });
  });

  it("refuses an empty text and one over 150 characters with VALIDATION_FAILED", async () => {
    const { owner, post, get } = await notificationsApp();
    for (const payload of [{ text: "   " }, { text: "a".repeat(151) }, {}]) {
      const response = await post("/api/notifications", payload);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect((await get("/api/notifications?page=0")).statusCode).toBe(400);
    expect((await get("/api/notifications?page=1.5")).statusCode).toBe(400);
    expect(await storedMessages(owner.cafeId)).toEqual([]);
  });

  it("sends a past message again as a new message that names its source", async () => {
    const { app, owner, post } = await notificationsApp();
    const first = await post("/api/notifications", { text: "Closed on Friday" });
    const sourceId = pageOf(first).items[0]?.id ?? "missing";
    await context.admin.query("UPDATE app.cafe_messages SET send_day = send_day - 1, finished_at = now(), recipients = 0, notified = 0 WHERE id = $1", [sourceId]);
    const response = await post(`/api/notifications/${sourceId}/resend`, {});
    expect(response.statusCode).toBe(201);
    expect(response.json<NotificationsPage>().items[0]).toMatchObject({ text: "Closed on Friday", state: "waiting" });
    expect(pageOf(response).items).toHaveLength(2);
    const today = await localDate(owner.cafeId);
    const stored = await storedMessages(owner.cafeId);
    expect(stored[0]).toMatchObject({ body: "Closed on Friday", send_day: today, resent_from: sourceId, created_by: owner.ownerId });
    // One job for each send, the first and this one.
    expect(await messageJobs(owner.cafeId)).toBe(2);
    expect(stored[0]?.id).not.toBe(sourceId);
    const audits = await auditRows(owner.cafeId);
    expect(audits[1]).toMatchObject({ entity_id: stored[0]?.id, changes: { sendDay: today, resentFrom: sourceId } });
    expect(JSON.stringify(audits[1]?.changes)).not.toContain("Closed on Friday");

    // An unknown id and another café's message answer NOT_FOUND, the day being free again so that only the id decides.
    await context.admin.query("UPDATE app.cafe_messages SET send_day = send_day - 2, finished_at = now(), recipients = 0, notified = 0 WHERE id = $1", [stored[0]?.id]);
    const other = await signUp(app);
    const theirs = await app.inject({ method: "POST", url: "/api/notifications", headers: withCookie(other.session), payload: { text: "Their secret news" } });
    const theirId = pageOf(theirs).items[0]?.id ?? "missing";
    for (const id of [randomUUID(), theirId]) {
      const missing = await post(`/api/notifications/${id}/resend`, {});
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: "NOT_FOUND", message: "This message is not in the list. Reload the page." });
    }
    expect((await post("/api/notifications/not-a-uuid/resend", {})).statusCode).toBe(400);
    expect(await storedMessages(owner.cafeId)).toHaveLength(2);
    expect(await storedMessages(other.cafeId)).toHaveLength(1);
    expect(await messageJobs(owner.cafeId)).toBe(2);
  });

  it("lists 20 messages to a page, newest first, with the state, the send time and the counts of each", async () => {
    const { owner, get } = await notificationsApp();
    // Message i was made i minutes ago, for the day 2026-01-01 plus i days: Message 1 is the newest.
    await context.admin.query(
      `INSERT INTO app.cafe_messages (cafe_id, body, created_by, send_day, created_at)
       SELECT $1::uuid, 'Message ' || i, $2::uuid, date '2026-01-01' + i, now() - make_interval(mins => i) FROM generate_series(1, 21) AS i`,
      [owner.cafeId, owner.ownerId],
    );
    const sentCard = await issueCard(owner.cafeId);
    const sendingCard = await issueCard(owner.cafeId);
    const { rows: sentRows } = await context.admin.query<{ created_at: Date }>(
      "INSERT INTO app.card_messages (cafe_id, message_id, card_id, notify) SELECT cafe_id, id, $2::uuid, true FROM app.cafe_messages WHERE cafe_id = $1 AND body = 'Message 1' RETURNING created_at",
      [owner.cafeId, sentCard.cardId],
    );
    await context.admin.query("UPDATE app.cafe_messages SET finished_at = now(), recipients = 7, notified = 5 WHERE cafe_id = $1 AND body = 'Message 1'", [owner.cafeId]);
    const { rows: sendingRows } = await context.admin.query<{ created_at: Date }>(
      "INSERT INTO app.card_messages (cafe_id, message_id, card_id, notify) SELECT cafe_id, id, $2::uuid, false FROM app.cafe_messages WHERE cafe_id = $1 AND body = 'Message 2' RETURNING created_at",
      [owner.cafeId, sendingCard.cardId],
    );
    // Finished with no row left (its cards were deleted): the time it finished stands for the send time.
    await context.admin.query("UPDATE app.cafe_messages SET finished_at = '2026-02-01T10:00:00Z', recipients = 0, notified = 0 WHERE cafe_id = $1 AND body = 'Message 3'", [owner.cafeId]);

    const page1 = pageOf(await get());
    expect(page1).toMatchObject({ total: 21, page: 1, pageSize: 20 });
    expect(page1.items).toHaveLength(20);
    expect(page1.items.map((item) => item.text).slice(0, 4)).toEqual(["Message 1", "Message 2", "Message 3", "Message 4"]);
    expect(page1.items[0]).toMatchObject({ state: "sent", sendDay: "2026-01-02", recipients: 7, notified: 5, sentAt: sentRows[0]?.created_at.toISOString() });
    expect(page1.items[1]).toMatchObject({ state: "sending", sendDay: "2026-01-03", recipients: null, notified: null, sentAt: sendingRows[0]?.created_at.toISOString() });
    expect(page1.items[2]).toMatchObject({ state: "sent", recipients: 0, notified: 0, sentAt: "2026-02-01T10:00:00.000Z" });
    expect(page1.items[3]).toMatchObject({ state: "waiting", sentAt: null, recipients: null, notified: null });
    const page2 = pageOf(await get("/api/notifications?page=2"));
    expect(page2).toMatchObject({ total: 21, page: 2, items: [{ text: "Message 21", state: "waiting" }] });
    expect(page2.items).toHaveLength(1);
  });

  it("tells when the next message can be sent: once the first is sent, and after the second at the café's next local midnight", async () => {
    const { owner, post, get } = await notificationsApp();
    expect(await get().then(pageOf)).toMatchObject({ items: [], total: 0, blocked: "none", nextSendAt: null });
    await post("/api/notifications", { text: "Today's news" });
    expect(await get().then(pageOf)).toMatchObject({ blocked: "sent_for_day", nextSendAt: null });
    await finishAll(owner.cafeId);
    expect(await get().then(pageOf)).toMatchObject({ blocked: "none", nextSendAt: null });
    await post("/api/notifications", { text: "More news" });
    const midnight = await nextMidnight(owner.cafeId);
    // 11 to 12 hours on from the café's 12:xx (fixed-offset zones have no daylight saving); 10 as the lower bound, as the
    // UTC hour can turn between the café's zone being set and this read.
    expect(Date.parse(midnight) - Date.now()).toBeGreaterThan(10 * 60 * 60 * 1000);
    expect(Date.parse(midnight) - Date.now()).toBeLessThanOrEqual(12 * 60 * 60 * 1000);
    expect(await get().then(pageOf)).toMatchObject({ blocked: "sent_for_day", nextSendAt: midnight });
    await finishAll(owner.cafeId);
    expect(await get().then(pageOf)).toMatchObject({ blocked: "sent_for_day", nextSendAt: midnight });
  });

  it("refuses a new message while one of an earlier day is still going out, and gives no time for the next", async () => {
    const { owner, post, get } = await notificationsApp();
    const first = await post("/api/notifications", { text: "Late news" });
    const firstId = pageOf(first).items[0]?.id ?? "missing";
    // The worker did not finish it on its day (a worker outage): it is yesterday's and still unfinished.
    await context.admin.query("UPDATE app.cafe_messages SET send_day = send_day - 1 WHERE cafe_id = $1", [owner.cafeId]);
    for (const response of [await post("/api/notifications", { text: "Next news" }), await post(`/api/notifications/${firstId}/resend`, {})]) {
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: "CONFLICT", message: GOING_OUT });
    }
    expect(await get().then(pageOf)).toMatchObject({ blocked: "sent_for_day", nextSendAt: null });
    expect(await storedMessages(owner.cafeId)).toHaveLength(1);
    expect(await messageJobs(owner.cafeId)).toBe(1);
  });

  it("counts the audience as the cards opted in to offers of this café only", async () => {
    const { app, owner, get } = await notificationsApp();
    const optedIn = await issueCard(owner.cafeId);
    await issueCard(owner.cafeId);
    await context.admin.query("UPDATE app.cards SET offers_opt_in_at = now() WHERE id = $1", [optedIn.cardId]);
    const other = await signUp(app);
    const theirs = await issueCard(other.cafeId);
    await context.admin.query("UPDATE app.cards SET offers_opt_in_at = now() WHERE id = $1", [theirs.cardId]);
    expect((await get().then(pageOf)).audience).toBe(1);
  });

  it("is for the owner only: no session is refused, and a device token is refused", async () => {
    const { app, owner } = await notificationsApp();
    const device = await pairDevice(app, owner);
    const calls = [
      { method: "GET", url: "/api/notifications" },
      { method: "POST", url: "/api/notifications", payload: { text: "Hello" } },
      { method: "POST", url: `/api/notifications/${randomUUID()}/resend`, payload: {} },
    ] as const;
    for (const call of calls) {
      const anonymous = await app.inject(call);
      expect(anonymous.statusCode, call.url).toBe(401);
      expect(anonymous.json()).toMatchObject({ code: "UNAUTHENTICATED" });
      expect((await app.inject({ ...call, headers: withBearer(device.accessToken) })).statusCode, call.url).toBe(403);
    }
    expect(await storedMessages(owner.cafeId)).toEqual([]);
  });
});
