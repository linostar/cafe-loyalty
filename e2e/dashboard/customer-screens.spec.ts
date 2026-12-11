import { readFile } from "node:fs/promises";
import { ICON_PNG_PATH, LOGO_SVG_PATH } from "@cafe-loyalty/ui";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectEveryControlNamed, expectLanguageAndFit, expectNoAxeViolations, expectTextSpacing, expectTextZoom, expectTouchTargets, expectUsableInForcedColors } from "../a11y.js";
import { renderSVG } from "uqr";
import { DEFAULT_CARD_COLORS } from "@cafe-loyalty/shared";
import { CUSTOMER_CSP, FONT_FILES, FONT_PATH, ICON_PATH, LOGO_PATH, cardStyle, customerCsp, t, type Lang } from "../../apps/server/src/customer-html.js";
import {
  cardSettingsView,
  cardView,
  deletedView,
  errorView,
  feedbackView,
  joinView,
  recoverView,
  restoreView,
  restoredView,
  undoEmailView,
  type CardSettingsView,
  type CardView,
  type FeedbackView,
} from "../../apps/server/src/customer-views.js";
import { nextStep } from "../../apps/server/src/customer-pages.js";
import { GOOGLE_WALLET_BADGES } from "../../apps/server/src/google-pass.js";

/**
 * Screenshots of every customer page at three widths, attached to the report for review (Step 13b). The pages are the
 * server's own views rendered with fake data, served with the customer pages' CSP, fonts and logo, so a font or image
 * the policy blocks shows up here too. No pixels are compared: font rendering differs between machines. Each page is
 * checked like the counter's (WCAG 2.2 AA with axe, 44 px touch targets, forced colours), down to the 320 px reflow width.
 */
const ORIGIN = "https://card.example.test";

const QR = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderSVG("fake-card-qr-for-screenshots-only", { border: 4 }))}`;
const PROGRAM = { en: { stampsRequired: 9, reward: "Free coffee" }, ar: { stampsRequired: 9, reward: "قهوة مجانية" } } as const;
const OFFER = {
  en: { headline: "Quiet afternoons · 20% off", details: "Monday to Thursday, 15:00–17:00, on Latte and Espresso." },
  ar: { headline: "عصرية هادئة · خصم 20%", details: "من الاثنين إلى الخميس، 15:00–17:00، على اللاتيه والإسبريسو." },
} as const;

/** The language a page's switch leads to. */
const other = (lang: Lang): Lang => (lang === "ar" ? "en" : "ar");

const card = (lang: Lang, overrides: Partial<CardView> = {}): string =>
  cardView(lang, {
    path: "/c/fake",
    cafeName: lang === "ar" ? "مقهى النجار" : "Café Najjar",
    colors: { ...DEFAULT_CARD_COLORS },
    logoPath: null,
    stampShape: "circle",
    stampMaskPath: null,
    holderName: lang === "ar" ? "رانيا حداد" : "Rania Haddad",
    stamps: 4,
    program: PROGRAM[lang],
    qr: QR,
    offer: OFFER[lang],
    wallet: { kind: "google", href: "/c/fake/google-pass", badge: GOOGLE_WALLET_BADGES[lang] },
    otherLangHref: `/c/fake?lang=${other(lang)}`,
    feedbackHref: "/f/fake?lang=en",
    hasEmail: true,
    ...overrides,
  });

const settings = (lang: Lang, overrides: Partial<CardSettingsView> = {}): string =>
  cardSettingsView(lang, {
    path: "/c/fake",
    cafeName: lang === "ar" ? "مقهى النجار" : "Café Najjar",
    maskedEmail: null,
    offersOptedIn: true,
    saved: undefined,
    values: {},
    errors: {},
    otherLangHref: `/c/fake/settings?lang=${other(lang)}`,
    ...overrides,
  });

const join = (lang: Lang, errors: Parameters<typeof joinView>[1]["errors"] = {}) =>
  joinView(lang, {
    path: "/join/fake",
    cafeName: lang === "ar" ? "مقهى النجار" : "Café Najjar",
    operatorName: "Loyalty Everywhere",
    program: PROGRAM[lang],
    formToken: "fake-form-token",
    // A fresh page has offers ticked, as the route opens it; one sent back keeps what was typed (here, offers unticked).
    values:
      Object.keys(errors).length === 0
        ? { offers: "yes" }
        : { name: errors.name === undefined ? "Rania" : "", countryCode: errors.countryCode === undefined ? "+961" : "+12345", phone: "70 12", email: "rana@example" },
    errors,
    otherLangHref: `/join/fake?lang=${other(lang)}`,
  });

const feedback = (lang: Lang, overrides: Partial<FeedbackView> = {}) =>
  feedbackView(lang, {
    path: "/f/fake",
    cafeName: lang === "ar" ? "مقهى النجار" : "Café Najjar",
    reviewUrl: "https://g.page/r/FakeReviewLink/review",
    state: "form",
    message: "",
    error: undefined,
    otherLangHref: `/f/fake?lang=${other(lang)}`,
    ...overrides,
  });

/** A café with colours, a logo and a stamp shape of its own (the logo is served at its hash's address). */
const BRANDED = { colors: { background: "#1f5a85", foreground: "#ffffff", label: "#e5eff7" }, logoPath: `/logos/${"ab".repeat(32)}.png`, stampShape: "bean" as const };

/**
 * Every customer page and state, each rendered in both languages (named `<view>-<lang>`), messages from the real catalog,
 * with the policy the server sends it (a card with the café's own colours allows its own stylesheet too).
 */
const VIEWS: readonly [name: string, view: (lang: Lang) => string, csp?: string][] = [
  ["card-branded", (lang) => card(lang, BRANDED), customerCsp(cardStyle(BRANDED.colors))],
  ["join", (lang) => join(lang)],
  ["join-errors", (lang) => join(lang, { name: t(lang, "nameInvalid"), phone: t(lang, "phoneInvalid"), email: t(lang, "emailInvalid"), privacy: t(lang, "privacyRequired") })],
  ["join-code-error", (lang) => join(lang, { countryCode: t(lang, "countryCodeInvalid") })],
  ["card", (lang) => card(lang)],
  ["card-nameless", (lang) => card(lang, { holderName: null })],
  ["card-cup", (lang) => card(lang, { stampShape: "cup" })],
  ["card-plate", (lang) => card(lang, { stampShape: "plate" })],
  [
    "card-full",
    (lang) => card(lang, { wallet: { kind: "apple", href: "/c/fake/apple-pass" }, stamps: 9, offer: undefined }),
  ],
  ["card-ready-no-wallet", (lang) => card(lang, { stamps: 9, offer: undefined, wallet: null, feedbackHref: undefined })],
  ["card-no-email", (lang) => card(lang, { hasEmail: false, feedbackHref: undefined })],
  ["card-no-program", (lang) => card(lang, { program: undefined, stamps: 2, offer: undefined, wallet: null, feedbackHref: undefined })],
  ["card-settings", (lang) => settings(lang)],
  ["card-settings-saved", (lang) => settings(lang, { maskedEmail: "r•••@example.com", offersOptedIn: false, saved: "offers" })],
  [
    "card-settings-errors",
    (lang) => settings(lang, { values: { email: "rana@example" }, errors: { email: t(lang, "emailInvalid"), delete: t(lang, "deleteConfirmRequired") } }),
  ],
  ["recover", (lang) => recoverView(lang, false, undefined, `/recover?lang=${other(lang)}`)],
  ["recover-sent", (lang) => recoverView(lang, true, undefined, `/recover?lang=${other(lang)}`)],
  ["restore", (lang) => restoreView(lang, "/r/fake", `/r/fake?lang=${other(lang)}`)],
  ["restore-delete-error", (lang) => restoreView(lang, "/r/fake", `/r/fake?lang=${other(lang)}`, t(lang, "deleteConfirmRequired"))],
  ["undo-email", (lang) => undoEmailView(lang, "/u/fake", undefined, `/u/fake?lang=${other(lang)}`)],
  ["undo-email-error", (lang) => undoEmailView(lang, "/u/fake", t(lang, "undoWrongEmail"), `/u/fake?lang=${other(lang)}`)],
  [
    "restored",
    (lang) =>
      restoredView(lang, [
        { href: "/c/one", label: lang === "ar" ? "مقهى النجار" : "Café Najjar" },
        { href: "/c/two", label: "Bean There" },
      ]),
  ],
  ["deleted", (lang) => deletedView(lang, `/deleted?lang=${other(lang)}`)],
  ["feedback", (lang) => feedback(lang)],
  ["feedback-no-review", (lang) => feedback(lang, { reviewUrl: null, message: "", error: t(lang, "feedbackEmpty") })],
  ["feedback-sent", (lang) => feedback(lang, { state: "sent" })],
  ["error", (lang) => errorView(lang, t(lang, "cardGone"), `/c/fake?lang=${other(lang)}`, { href: `/recover?lang=${lang}`, label: t(lang, "restoreCard") })],
  ["error-no-next-step", (lang) => errorView(lang, t(lang, "joinPaused", { cafe: lang === "ar" ? "مقهى النجار" : "Café Najjar" }), `/join/fake?lang=${other(lang)}`)],
  // The states no page above shows (UX Phase 6, C18).
  ["join-no-program", (lang) => joinView(lang, { path: "/join/fake", cafeName: lang === "ar" ? "مقهى النجار" : "Café Najjar", operatorName: "Loyalty Everywhere", program: undefined, formToken: "fake-form-token", values: {}, errors: {}, otherLangHref: `/join/fake?lang=${other(lang)}` })],
  ["card-settings-email", (lang) => settings(lang, { maskedEmail: "r•••@example.com" })],
  ["recover-error", (lang) => recoverView(lang, false, t(lang, "emailInvalid"), `/recover?lang=${other(lang)}`, "rana@example")],
  ["feedback-done", (lang) => feedback(lang, { state: "done" })],
  ["feedback-closed", (lang) => feedback(lang, { state: "closed" })],
  ...(["linkExpired", "failed", "notFound"] as const).map(
    (key): [string, (lang: Lang) => string] => [`error-${key}`, (lang) => errorView(lang, t(lang, key), `/c/fake?lang=${other(lang)}`, nextStep(lang, key, "GET", "/c/fake"))],
  ),
];

const PAGES = VIEWS.flatMap(([name, view, csp = CUSTOMER_CSP]) => (["en", "ar"] as const).map((lang) => ({ name: `${name}-${lang}`, html: view(lang), lang, csp })));

/** Serves `html` at the origin's root as the server would, with its policy, and the customer pages' fonts and logos next to it. */
async function serve(page: Page, html: string, csp = CUSTOMER_CSP): Promise<{ blocked: string[] }> {
  const blocked: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy/i.test(message.text())) {
      blocked.push(message.text());
    }
  });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith(FONT_PATH)) {
      const file = FONT_FILES.get(pathname.slice(FONT_PATH.length));
      await (file === undefined
        ? route.fulfill({ status: 404 })
        : route.fulfill({ status: 200, contentType: file.endsWith(".woff2") ? "font/woff2" : "font/woff", body: await readFile(file) }));
    } else if (pathname === LOGO_PATH) {
      await route.fulfill({ status: 200, contentType: "image/svg+xml", body: await readFile(LOGO_SVG_PATH) });
    } else if (pathname === ICON_PATH || pathname.startsWith("/logos/")) {
      // A café's logo is a square PNG: the product's icon stands in for one.
      await route.fulfill({ status: 200, contentType: "image/png", body: await readFile(ICON_PNG_PATH) });
    } else {
      await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", headers: { "content-security-policy": csp }, body: html });
    }
  });
  return { blocked };
}

async function capture(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

for (const width of [1440, 1024, 390, 320] as const) {
  test.describe(`customer pages at ${String(width)} px`, () => {
    test.use({ viewport: { width, height: width <= 390 ? 844 : 900 }, isMobile: width <= 390, hasTouch: width <= 390 });

    for (const { name, html, lang, csp } of PAGES) {
      test(name, async ({ page }, testInfo) => {
        const { blocked } = await serve(page, html, csp);
        await page.goto(`${ORIGIN}/`);
        // Every page, error pages included, has one level-one heading.
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        // The self-hosted font loaded under the page's own policy, and nothing was refused.
        expect(await page.evaluate(() => document.fonts.check('16px "IBM Plex Sans Arabic"'))).toBe(true);
        expect(blocked).toEqual([]);
        await capture(page, testInfo, `customer-${name}-${String(width)}`);
        await expectLanguageAndFit(page, lang);
        await expectEveryControlNamed(page);
        await expectNoAxeViolations(page);
        await expectTouchTargets(page);
        await expectUsableInForcedColors(page);
        await expectTextSpacing(page, lang);
        await expectTextZoom(page, lang);
      });
    }
  });
}

test.describe("customer page details", () => {
  test("signup has offers ticked, names the operator and takes an optional recovery email", async ({ page }) => {
    await serve(page, join("en"));
    await page.goto(`${ORIGIN}/`);
    await expect(page.getByRole("checkbox", { name: t("en", "offersLabel", { cafe: "Café Najjar" }) })).toBeChecked();
    await expect(page.locator("#privacy-text")).toContainText("Loyalty Everywhere");
    await expect(page.getByLabel(t("en", "joinEmailLabel"))).not.toHaveAttribute("required");
    await expect(page.getByText(t("en", "alreadyHaveCard"))).toBeVisible();
  });

  test("the card shows its stamps as the café's shapes, full up to its count, and says the count only to screen readers", async ({ page }) => {
    await serve(page, card("en", { stampShape: "cup" }));
    await page.goto(`${ORIGIN}/`);
    // The holder's name under the title.
    await expect(page.locator(".card-face .holder")).toHaveText("Rania Haddad");
    await expect(page.locator(".stamp-grid .stamp")).toHaveCount(9);
    await expect(page.locator(".stamp-grid .stamp.is-filled")).toHaveCount(4);
    await expect(page.locator(".stamp-grid svg")).toHaveCount(9);
    // Rows as the passes have them (at most 5, spread evenly: 9 is 5 and 4), inside the card's padding at any width.
    for (const width of [320, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      const { rows, inside } = await page.locator(".card-face").evaluate((face) => {
        const bounds = face.getBoundingClientRect();
        const padding = parseFloat(getComputedStyle(face).paddingInlineStart);
        const stamps = [...face.querySelectorAll(".stamp")].map((stamp) => stamp.getBoundingClientRect());
        const perRow = new Map<number, number>();
        for (const stamp of stamps) {
          perRow.set(Math.round(stamp.top), (perRow.get(Math.round(stamp.top)) ?? 0) + 1);
        }
        return {
          rows: [...perRow.values()],
          inside: stamps.every((stamp) => stamp.left >= bounds.left + padding - 0.5 && stamp.right <= bounds.right - padding + 0.5),
        };
      });
      expect(rows, `at ${String(width)} px`).toEqual([5, 4]);
      expect(inside, `at ${String(width)} px`).toBe(true);
    }
    const count = page.getByText("4 of 9 stamps", { exact: true });
    await expect(count).toHaveClass("visually-hidden");
    expect(await count.evaluate((element) => element.getBoundingClientRect().width)).toBeLessThanOrEqual(1);
  });

  test("a ready reward stands out, and a card without an email asks for one", async ({ page }) => {
    await serve(page, card("en", { stamps: 9, hasEmail: false }));
    await page.goto(`${ORIGIN}/`);
    await expect(page.locator(".reward.is-ready")).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: t("en", "rewardReadyHeading") })).toBeVisible();
    await expect(page.getByRole("link", { name: t("en", "emailNudgeLink") })).toHaveAttribute("href", "/c/fake/settings?lang=en#email-title");
    await expect(page.getByText(t("en", "walletHint"))).toBeVisible();
  });

  test("the card puts the wallet button first, in view on a small phone without scrolling, before the QR", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    for (const lang of ["en", "ar"] as const) {
      await serve(page, card(lang, { wallet: { kind: "apple", href: "/c/fake/apple-pass" } }));
      await page.goto(`${ORIGIN}/`);
      const wallet = page.getByRole("link", { name: t(lang, "addToAppleWallet") });
      await expect(wallet).toBeInViewport();
      // The hint follows it as plain text, ahead of the card's heading.
      const order = await page.evaluate(() => [...document.querySelectorAll("main .wallet-row, main .aside, main h1, main img.qr")].map((element) => element.className || element.tagName));
      expect(order.slice(0, 4)).toEqual(["wallet-row", "aside", "H1", "qr"]);
      await page.unrouteAll();
    }
  });

  // Which language switch each page gets is the routes' choice, tested with them (customer-pages.integration.test.ts).
  test("every page offers a home-screen icon and a theme colour", async ({ page }) => {
    await serve(page, deletedView("ar", "/deleted?lang=en"));
    await page.goto(`${ORIGIN}/`);
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", ICON_PATH);
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", /^#[0-9a-f]{6}$/i);
  });
});
