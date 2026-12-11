import { MESSAGES_QUEUE, sendInTransaction, withCafe, type Database, type PgBoss } from "@cafe-loyalty/db";
import { ApiError, NOTIFICATIONS_PAGE_SIZE, apiText, notificationCreateSchema, notificationsQuerySchema, type Notification, type NotificationsPage } from "@cafe-loyalty/shared";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely, type Transaction } from "kysely";
import { z } from "zod";
import { ownerOf } from "./access.js";
import { audit } from "./db-helpers.js";
import { parseInput } from "./http-errors.js";

export interface NotificationRoutesOptions {
  db: Kysely<Database>;
  /** The job queue, to send a message at once; undefined when it could not start: the worker's 5-minute run sends it then. */
  jobs: PgBoss | undefined;
}

const idParams = z.object({ id: z.uuid(apiText("Use a message from the list.")) });

/** The send day of a message sent now: the café's local date at this moment, at any hour. Used in a query on `cafes`. */
const SEND_DAY = sql`(now() AT TIME ZONE time_zone)::date`;

/**
 * Whether the café's messages leave no room for a new one on `sendDay` (YYYY-MM-DD): `taken` when one is for that day
 * or one of an earlier day is still unfinished, and `waiting` when only such an unfinished one blocks. A late message
 * (one the worker could not finish on its day) must finish first: the next one would replace it on the passes, and its
 * notifications would be lost.
 */
async function dayTaken(trx: Transaction<Database>, sendDay: string): Promise<{ taken: boolean; waiting: boolean }> {
  const rows = await trx
    .selectFrom("cafe_messages")
    .select(sql<boolean>`send_day = ${sendDay}::date`.as("same_day"))
    .where(sql<boolean>`send_day = ${sendDay}::date OR finished_at IS NULL`)
    .execute();
  return { taken: rows.length > 0, waiting: rows.length > 0 && !rows.some((row) => row.same_day) };
}

/** A page of the café's messages, newest first, with the audience and whether and until when the owner cannot send. */
async function notificationsPage(trx: Transaction<Database>, cafeId: string, page: number): Promise<NotificationsPage> {
  const cafe = await trx
    .selectFrom("cafes")
    .select([
      "plan",
      "time_zone",
      sql<string>`to_char(${SEND_DAY}, 'YYYY-MM-DD')`.as("send_day"),
      // When the send day taken now is over: the café's next local midnight (00:00 of the next date), when the next send day opens.
      sql<Date>`((${SEND_DAY}) + 1 + time '00:00') AT TIME ZONE time_zone`.as("next_send_at"),
    ])
    .where("id", "=", cafeId)
    .executeTakeFirstOrThrow();
  const { taken, waiting } = await dayTaken(trx, cafe.send_day);
  const total = await trx.selectFrom("cafe_messages").select(({ fn }) => fn.countAll<string>().as("count")).executeTakeFirstOrThrow();
  const audience = await trx.selectFrom("cards").select(({ fn }) => fn.countAll<string>().as("count")).where("offers_opt_in_at", "is not", null).executeTakeFirstOrThrow();
  const rows = await trx
    .selectFrom("cafe_messages")
    .select([
      "id",
      "body",
      "finished_at",
      "recipients",
      "notified",
      sql<string>`to_char(send_day, 'YYYY-MM-DD')`.as("day"),
      sql<Date | null>`(SELECT min(card_messages.created_at) FROM card_messages WHERE card_messages.message_id = cafe_messages.id)`.as("first_card_at"),
    ])
    .orderBy("created_at", "desc")
    .orderBy("id")
    .limit(NOTIFICATIONS_PAGE_SIZE)
    .offset((page - 1) * NOTIFICATIONS_PAGE_SIZE)
    .execute();
  const blocked = cafe.plan === "suspended" ? "suspended" : taken ? "sent_for_day" : "none";
  return {
    items: rows.map(
      (row): Notification => ({
        id: row.id,
        text: row.body,
        state: row.finished_at !== null ? "sent" : row.first_card_at !== null ? "sending" : "waiting",
        sendDay: row.day,
        sentAt: (row.first_card_at ?? row.finished_at)?.toISOString() ?? null,
        recipients: row.recipients,
        notified: row.notified,
      }),
    ),
    total: Number(total.count),
    page,
    pageSize: NOTIFICATIONS_PAGE_SIZE,
    audience: Number(audience.count),
    timeZone: cafe.time_zone,
    blocked,
    // Null when an unfinished message of an earlier day blocks: the next send waits for it, not for a time.
    nextSendAt: blocked === "sent_for_day" && !waiting ? cafe.next_send_at.toISOString() : null,
  };
}

/** The owner's push notifications (design 2026-12-10): a short message for the customers' passes, one a day, sent by the worker. */
export function notificationRoutes(app: FastifyInstance, options: NotificationRoutesOptions, done: (error?: Error) => void): void {
  const { db, jobs } = options;

  /**
   * Saves a message for the café's send day, new (`text`) or as a repeat of the café's message `resentFrom`, queues the
   * worker's job that sends it at once (in the same transaction, so the job exists exactly when the message does), and
   * answers page 1. The café row is locked first, so two messages at once cannot both find the day free; the unique key
   * stays as the database's own guard.
   */
  async function save(owner: { cafeId: string; ownerId: string }, source: { text: string } | { resentFrom: string }): Promise<NotificationsPage> {
    return withCafe(db, owner.cafeId, async (trx) => {
      const cafe = await trx
        .selectFrom("cafes")
        .select(["plan", sql<string>`to_char(${SEND_DAY}, 'YYYY-MM-DD')`.as("send_day")])
        .where("id", "=", owner.cafeId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (cafe.plan === "suspended") {
        throw new ApiError("CONFLICT", apiText("Your café's plan is suspended. You cannot send messages."));
      }
      const { taken, waiting } = await dayTaken(trx, cafe.send_day);
      if (waiting) {
        throw new ApiError("CONFLICT", apiText("Your last message is still going out. You can send the next one once it is sent."));
      }
      if (taken) {
        throw new ApiError("CONFLICT", apiText("You already sent a message for that day. You can send one message a day."));
      }
      let body: string;
      let resentFrom: string | null = null;
      if ("text" in source) {
        body = source.text;
      } else {
        // Only this café's messages are found (row-level security): another café's id is as unknown as a made-up one.
        const original = await trx.selectFrom("cafe_messages").select("body").where("id", "=", source.resentFrom).executeTakeFirst();
        if (original === undefined) {
          throw new ApiError("NOT_FOUND", apiText("This message is not in the list. Reload the page."));
        }
        body = original.body;
        resentFrom = source.resentFrom;
      }
      const { id } = await trx
        .insertInto("cafe_messages")
        .values({ cafe_id: owner.cafeId, body, created_by: owner.ownerId, send_day: cafe.send_day, resent_from: resentFrom })
        .returning("id")
        .executeTakeFirstOrThrow();
      // Never the text: the audit log holds no content the owner wrote.
      await audit(trx, {
        cafeId: owner.cafeId,
        actorType: "owner",
        actorId: owner.ownerId,
        action: "notification.sent",
        entityType: "cafe_message",
        entityId: id,
        changes: resentFrom === null ? { sendDay: cafe.send_day } : { sendDay: cafe.send_day, resentFrom },
      });
      if (jobs !== undefined) {
        // The job sends this café's due messages only. No singletonKey: on this queue's standard policy a key is unique
        // only with singletonSeconds, and a café needs no throttle: at most one 201 for each send day, and a refused send
        // rolls back its job.
        await sendInTransaction(jobs, trx, MESSAGES_QUEUE, { cafeId: owner.cafeId });
      }
      return notificationsPage(trx, owner.cafeId, 1);
    });
  }

  app.get("/notifications", { config: { access: "owner" } }, async (request): Promise<NotificationsPage> => {
    const { cafeId } = ownerOf(request);
    const { page } = parseInput(notificationsQuerySchema, request.query);
    return withCafe(db, cafeId, (trx) => notificationsPage(trx, cafeId, page));
  });

  /** Saves the owner's message for today in the café and queues its send at once. */
  app.post("/notifications", { config: { access: "owner" } }, async (request, reply) => {
    const owner = ownerOf(request);
    const body = parseInput(notificationCreateSchema, request.body);
    const page = await save(owner, { text: body.text });
    request.log.info({ cafeId: owner.cafeId }, "notification saved");
    return reply.code(201).send(page);
  });

  /** Sends a message of the café again as a new one, which names its source. */
  app.post("/notifications/:id/resend", { config: { access: "owner" } }, async (request, reply) => {
    const owner = ownerOf(request);
    const { id } = parseInput(idParams, request.params);
    const page = await save(owner, { resentFrom: id });
    request.log.info({ cafeId: owner.cafeId }, "notification saved");
    return reply.code(201).send(page);
  });

  done();
}
