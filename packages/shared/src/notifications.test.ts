import { describe, expect, it } from "vitest";
import { notificationCreateSchema, notificationsQuerySchema } from "./notifications.js";

describe("notificationCreateSchema", () => {
  it("takes 1 to 150 characters after trimming", () => {
    expect(notificationCreateSchema.parse({ text: "  Closed on Friday  " })).toEqual({ text: "Closed on Friday" });
    expect(notificationCreateSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(notificationCreateSchema.safeParse({ text: "a".repeat(150) }).success).toBe(true);
    expect(notificationCreateSchema.safeParse({ text: "a".repeat(151) }).success).toBe(false);
  });

  it("counts Arabic letters as one and an emoji as its JavaScript length, never less than the database counts", () => {
    expect(notificationCreateSchema.safeParse({ text: "ق".repeat(150) }).success).toBe(true);
    expect(notificationCreateSchema.safeParse({ text: "☕".repeat(150) }).success).toBe(true);
    expect(notificationCreateSchema.safeParse({ text: "😀".repeat(75) }).success).toBe(true);
    expect(notificationCreateSchema.safeParse({ text: "😀".repeat(76) }).success).toBe(false);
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
