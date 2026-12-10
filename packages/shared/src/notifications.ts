import { z } from "zod";
import { apiText } from "./api-messages.js";
import { FORMAT_CHARACTERS } from "./holder-name.js";

/** The longest message the owner can send; zod counts code points, as the database's char_length check does, so an emoji is one character in both. */
export const NOTIFICATION_MAX_LENGTH = 150;

/** The Push notifications page lists this many messages a page, newest first. */
export const NOTIFICATIONS_PAGE_SIZE = 20;

/**
 * The owner's message to the customers' wallet passes (`POST /api/notifications`): invisible format characters dropped
 * (a direction override could make it read as another text on a lock screen) and every control character but the line
 * break dropped (PostgreSQL refuses U+0000), then NFC-normalized (a letter, a dropped invisible character and an accent
 * compose), before it is trimmed and counted.
 */
export const notificationCreateSchema = z.object({
  text: z
    .string()
    .transform((text) => text.replace(FORMAT_CHARACTERS, "").replace(/[^\P{Cc}\n]/gu, "").normalize("NFC"))
    .pipe(z.string().trim().min(1, apiText("Write the message.")).max(NOTIFICATION_MAX_LENGTH, apiText("Use at most 150 characters."))),
});

/** `GET /api/notifications?page=`. */
export const notificationsQuerySchema = z.object({
  page: z.coerce
    .number()
    .int(apiText("Use a page number from the list."))
    .min(1, apiText("Use a page number from the list."))
    .max(100_000, apiText("Use a page number from the list."))
    .default(1),
});

export const notificationSchema = z.object({
  id: z.uuid(),
  text: z.string(),
  /** waiting: no card has it yet. sending: some cards have it. sent: finished. */
  state: z.enum(["waiting", "sending", "sent"]),
  /** The café-local day it goes out (YYYY-MM-DD). */
  sendDay: z.iso.date(),
  /** The time of its first card_messages row (finished_at when no row is left); null while waiting. */
  sentAt: z.iso.datetime({ offset: false }).nullable(),
  /** Null until sent. */
  recipients: z.int().min(0).nullable(),
  notified: z.int().min(0).nullable(),
});

/** A page of the messages, newest first, with what the owner needs to know before sending the next. */
export const notificationsPageSchema = z.object({
  items: z.array(notificationSchema),
  total: z.int().min(0),
  page: z.int().min(1),
  pageSize: z.int().min(1),
  /** Cards opted in to offers now. */
  audience: z.int().min(0),
  timeZone: z.string(),
  /** Why the owner cannot send now. */
  blocked: z.enum(["none", "sent_for_day", "suspended"]),
  /**
   * When blocked is "sent_for_day": 20:00 café time on the taken send day, when the next send day opens. Null otherwise,
   * and also when the block is an unfinished message of an earlier day: the next send waits until it is sent.
   */
  nextSendAt: z.iso.datetime({ offset: false }).nullable(),
});

export type NotificationCreate = z.output<typeof notificationCreateSchema>;
export type Notification = z.output<typeof notificationSchema>;
export type NotificationsPage = z.output<typeof notificationsPageSchema>;
