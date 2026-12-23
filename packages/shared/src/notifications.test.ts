import { describe, expect, it } from "vitest";
import { API_MESSAGES_AR } from "./api-messages.js";
import { NOTIFICATIONS_PER_DAY, notificationCreateSchema, notificationsQuerySchema } from "./notifications.js";

describe("NOTIFICATIONS_PER_DAY", () => {
  it("is the 2 that the texts and the database say", () => {
    // Changing it means changing the API refusal and the dashboard texts (and their Arabic, which says رسالتين), and a
    // migration for the CHECK on cafe_messages.day_slot (0051): only then change this test.
    expect(NOTIFICATIONS_PER_DAY).toBe(2);
    expect(Object.keys(API_MESSAGES_AR)).toContain("You already sent 2 messages for that day. You can send up to 2 messages a day.");
  });
});

describe("notificationCreateSchema", () => {
  it("takes 1 to 150 characters after trimming", () => {
    expect(notificationCreateSchema.parse({ text: "  Closed on Friday  " })).toEqual({ text: "Closed on Friday" });
    expect(notificationCreateSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(notificationCreateSchema.safeParse({ text: "a".repeat(150) }).success).toBe(true);
    expect(notificationCreateSchema.safeParse({ text: "a".repeat(151) }).success).toBe(false);
  });

  it("counts an Arabic letter and an emoji as one character each, as the database's check does", () => {
    expect(notificationCreateSchema.safeParse({ text: "ق".repeat(150) }).success).toBe(true);
    expect(notificationCreateSchema.safeParse({ text: "☕".repeat(150) }).success).toBe(true);
    // zod counts code points, as PostgreSQL's char_length does: an emoji is one, though its JavaScript length is 2.
    expect(notificationCreateSchema.safeParse({ text: "😀".repeat(150) }).success).toBe(true);
    expect(notificationCreateSchema.safeParse({ text: "😀".repeat(151) }).success).toBe(false);
  });

  it("drops control and invisible format characters but keeps line breaks", () => {
    // PostgreSQL refuses U+0000, and a direction override would reach the customers' lock screens.
    expect(notificationCreateSchema.parse({ text: "a\u0000b" })).toEqual({ text: "ab" });
    expect(notificationCreateSchema.parse({ text: "\u202Eabc" })).toEqual({ text: "abc" });
    expect(notificationCreateSchema.parse({ text: "a\nb" })).toEqual({ text: "a\nb" });
    // Only what is left is counted: a text of control characters alone is empty.
    expect(notificationCreateSchema.safeParse({ text: "\u0000\u202E" }).success).toBe(false);
    // NFC: a letter and its combining accent become the one accented letter.
    expect(notificationCreateSchema.parse({ text: "e\u0301" })).toEqual({ text: "é" });
  });

  it("normalizes after the invisible characters are dropped, so a letter, a dropped character and an accent compose", () => {
    // Normalizing first would leave 151 code points: the zero-width space keeps the letter and the accent apart.
    const parsed = notificationCreateSchema.safeParse({ text: "a".repeat(149) + "e\u200b\u0301" });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.text).toBe("a".repeat(149) + "é");
  });
});

describe("notificationsQuerySchema", () => {
  it("reads the page from text, takes page 1 when it is left out and refuses a page that is not a whole number from 1", () => {
    expect(notificationsQuerySchema.parse({ page: "3" })).toEqual({ page: 3 });
    expect(notificationsQuerySchema.parse({})).toEqual({ page: 1 });
    expect(notificationsQuerySchema.safeParse({ page: "0" }).success).toBe(false);
    expect(notificationsQuerySchema.safeParse({ page: "1.5" }).success).toBe(false);
    expect(notificationsQuerySchema.safeParse({ page: "100001" }).success).toBe(false);
  });
});
