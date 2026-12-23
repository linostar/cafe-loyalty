import { PRODUCT_NAME } from "@cafe-loyalty/shared";
import { expect, test, type Route } from "@playwright/test";
import { SESSION, mockApi, reply } from "./api-mock.js";

// Fake messages for the test only. The café has 14 cards that accepted offers and room for one more message today.
const EARLIER = { id: "8b2d2b63-8d66-4b1f-8b6f-1e5d2c3b4a51", text: "Open late", state: "sent", sendDay: "2026-12-09", sentAt: "2026-12-09T08:00:00.000Z", recipients: 12, notified: 9 };
const PAGE = { items: [EARLIER], total: 1, page: 1, pageSize: 20, audience: 14, timeZone: "Asia/Beirut", blocked: "none", nextSendAt: null };
/** What the server answers once the message is saved: it is queued to go out at once, and as the day's second it is the last until the café's midnight. */
const SAVED = {
  ...PAGE,
  items: [{ id: "9c3e3c74-9e77-4c2a-9c7a-2f6e3d4c5b64", text: "Closed on Friday", state: "waiting", sendDay: "2026-12-11", sentAt: null, recipients: null, notified: null }, EARLIER],
  total: 2,
  blocked: "sent_for_day",
  // 00:00 on December 12 in Beirut (UTC+2).
  nextSendAt: "2026-12-11T22:00:00.000Z",
};
const REFUSED = { code: "CONFLICT", message: "You already sent 2 messages for that day. You can send up to 2 messages a day.", retryable: false };
// The page shows the count as an isolated number in Arabic (U+2068 and U+2069), and 14 takes the form `other`.
const CONFIRM_AR = "نعم، أرسل إلى ⁨14⁩ بطاقة";

test("sends a message after a confirmation and shows it in the history", async ({ page }) => {
  let current: unknown = PAGE;
  let posted: unknown = null;
  await mockApi(page, {
    "GET /api/auth/session": reply(200, SESSION),
    "GET /api/notifications": (route: Route) => route.fulfill({ json: current }),
    "POST /api/notifications": async (route: Route) => {
      posted = route.request().postDataJSON();
      current = SAVED;
      await route.fulfill({ status: 201, json: SAVED });
    },
  });
  await page.goto("/notifications");
  await page.getByRole("textbox", { name: "Message" }).fill("Closed on Friday");
  // Exactly "Send": the history's buttons are named "Send again: ...".
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.getByRole("button", { name: "Yes, send to 14 cards" }).click();
  // Found by its text: the page's notice is one of the status regions of the dashboard.
  await expect(page.getByText("The message is being sent to your customers.")).toBeVisible();
  expect(posted).toEqual({ text: "Closed on Friday" });
  await expect(page.getByRole("heading", { level: 2, name: "Push notifications" })).toBeFocused();
  await expect(page.getByRole("row", { name: /Closed on Friday/ })).toContainText("Waiting");
  // The day's messages are used: no box, and no Send again.
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
  await expect(page.getByText(/^You already sent 2 messages for .+\. You can send the next one from .+\.$/)).toBeVisible();
});

test("opens from the More group of the navigation and titles the window", async ({ page }) => {
  await mockApi(page, {
    "GET /api/auth/session": reply(200, SESSION),
    "GET /api/notifications": reply(200, PAGE),
  });
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Dashboard" });
  await nav.getByRole("button", { name: "More", exact: true }).click();
  await nav.getByRole("link", { name: "Push notifications" }).click();
  await expect(page).toHaveURL(/\/notifications$/);
  await expect(page.getByRole("heading", { level: 2, name: "Push notifications" })).toBeVisible();
  await expect(page).toHaveTitle(`Push notifications · ${PRODUCT_NAME} Dashboard`);
});

test("shows the server's refusal when the day's messages were already sent", async ({ page }) => {
  await mockApi(page, {
    "GET /api/auth/session": reply(200, SESSION),
    "GET /api/notifications": reply(200, PAGE),
    "POST /api/notifications": reply(409, REFUSED),
  });
  await page.goto("/notifications");
  await page.getByRole("textbox", { name: "Message" }).fill("Closed on Friday");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("button", { name: "Yes, send to 14 cards" }).click();
  await expect(page.getByRole("alert")).toContainText("You already sent 2 messages for that day.");
  // Nothing was saved: what was typed stays for the owner to keep or change.
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("Closed on Friday");
});

test("works in Arabic: the page, the confirm step and the refusal", async ({ page }) => {
  await mockApi(page, {
    "GET /api/auth/session": reply(200, SESSION),
    "GET /api/notifications": reply(200, PAGE),
    "POST /api/notifications": reply(409, REFUSED),
  });
  await page.goto("/notifications");
  await page.getByRole("button", { name: "العربية" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "الإشعارات" })).toBeVisible();
  await page.getByRole("textbox", { name: "الرسالة" }).fill("مغلقون يوم الجمعة");
  await page.getByRole("button", { name: "إرسال", exact: true }).click();
  await page.getByRole("button", { name: CONFIRM_AR }).click();
  await expect(page.getByRole("alert")).toContainText("سبق أن أرسلت رسالتين لذلك اليوم.");
  await expect(page.getByRole("alert")).not.toContainText("You already sent");
});
