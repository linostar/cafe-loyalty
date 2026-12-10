import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { EMAIL_UNDO_PATH, FEEDBACK_PATH, GOOGLE_PASS_LAYOUT_VERSION, GOOGLE_PASS_UPDATE_QUEUE, cafeLogoPath, feedbackUrl, loadAppleLogo, loadCafeBranding, loadCardMessage, loadCardOffer, loadFeedbackRequest, loadStampMask, offerText, stampMaskPath as stampMaskPathOf, signEmailUndoToken, signFeedbackToken, verifyEmailUndoToken, verifyFeedbackToken, setLookup, useCafe, withCafe, withLookup, type Database, type GoogleWalletConfig, type PgBoss } from "@cafe-loyalty/db";
import { arabicOr, DEFAULT_COUNTRY_CODE, PICTURE_STAMP_SHAPE, isSilhouetteShape, joinCodeSchema, linkTokenSchema, normalizePhoneInput, ownerEmailSchema, parseCountryCode, parseHolderName, singleLine } from "@cafe-loyalty/shared";
import { ICON_PNG_PATH, LOGO_SVG_PATH } from "@cafe-loyalty/ui";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql, type Kysely, type Transaction } from "kysely";
import { renderSVG } from "uqr";
import { APPLE_PASS_LAYOUT_VERSION, applePassToken, buildApplePass, type ApplePassConfig } from "./apple-pass.js";
import type { BackgroundTasks } from "./background.js";
import { deleteCard } from "./card-deletion.js";
import { hashToken, newToken } from "./credentials.js";
import { cardEmailColumns, emailLookup, encryptPhone, phoneLookup, readCardEmail, signCardQr, type CustomerSecrets } from "./customer-crypto.js";
import { CUSTOMER_CSP, FONT_FILES, FONT_PATH, ICON_PATH, LOGO_PATH, PRIVACY_NOTICE_VERSION, cardStyle, count, customerCsp, pickLang, shownNoticeVersion, t, type Lang, type MessageKey } from "./customer-html.js";
import { cardSettingsView, cardView, deletedView, errorView, feedbackView, joinView, recoverView, restoreView, restoredView, undoEmailView, type FeedbackView, type JoinView, type NextStep, type SettingsSection } from "./customer-views.js";
import { audit, now, secondsFromNow } from "./db-helpers.js";
import { GOOGLE_LOGO_PNG, GOOGLE_WALLET_BADGES, googleSaveUrl } from "./google-pass.js";
import { findStampMask, registerLogoFiles } from "./logo-routes.js";
import type { EmailMessage, Mailer } from "./mailer.js";
import { queueOne, queuePassUpdate } from "./pass-updates.js";
import { RateLimiter, clientKey } from "./rate-limit.js";
import { parseStampPicture, stampPicturePng, type StampLayoutVersion } from "./stamp-picture.js";

const MINUTE = 60;
/** A feedback message's longest length, in characters (the column's check, migration 0015). */
export const FEEDBACK_MAX_LENGTH = 2000;
/** How long after a visit its feedback link takes a message, so an old pass cannot fill the inbox months later. */
export const FEEDBACK_OPEN_DAYS = 30;
const HOUR = 60 * MINUTE;
/** A recovery link works for this long (AC 8). */
export const RECOVERY_TOKEN_TTL_SECONDS = 30 * MINUTE;
/**
 * Every signup takes at least this long, so the reply's timing cannot tell whether the number already had a card
 * (AC 5): the work differs by a row or two, far less than this.
 */
export const MIN_SIGNUP_MS = 400;
/** Card deletion likewise takes at least this long, so linked and unlinked cards cannot be told apart by it. */
export const MIN_DELETE_MS = 300;
/** SQLSTATE of a foreign key refusing an insert whose referenced row is gone. */
const FOREIGN_KEY_VIOLATION = "23503";

async function atLeast(started: number, ms: number): Promise<void> {
  const remaining = ms - (Date.now() - started);
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

/** A 256-bit secret in base64url, as card, recovery and form tokens are. */
const isToken = (value: string): boolean => linkTokenSchema.safeParse(value).success;

export interface CustomerPagesOptions {
  db: Kysely<Database>;
  mailer: Mailer;
  background: BackgroundTasks;
  /** This server's public address: recovery links point at it. */
  publicUrl: string;
  /** Who runs the service, as the signup page's privacy notice names them (OPERATOR_NAME). */
  operatorName: string;
  secrets: CustomerSecrets;
  /** The job queue, for pass updates after a recovery. */
  jobs: PgBoss | undefined;
  /** Apple Wallet settings; without them the web card offers no Apple pass. */
  apple?: ApplePassConfig | undefined;
  /** Google Wallet settings; without them the web card offers no Google pass. */
  google?: GoogleWalletConfig | undefined;
  /** Overrides for tests: signups per café per hour (default 1,000). */
  limits?: { signupPerCafe?: number };
}

/** A customer-facing failure, shown as a page in the visitor's language. */
class PageError extends Error {
  constructor(
    readonly status: number,
    readonly key: MessageKey,
    readonly values: Readonly<Record<string, string | number>> = {},
  ) {
    super(key);
    this.name = "PageError";
  }
}

type Form = Readonly<Record<string, string | undefined>>;

/** The submitted fields that are text; anything else (a JSON number or object) counts as missing. */
const formOf = (request: FastifyRequest): Form =>
  typeof request.body === "object" && request.body !== null
    ? Object.fromEntries(Object.entries(request.body).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : {};

const queryLang = (request: FastifyRequest): unknown => (request.query as { lang?: unknown } | undefined)?.lang;

/**
 * Whether the browser is on an Apple device, which can add a pass to Apple Wallet (an iPhone, an iPad, or a Mac with
 * Wallet through iCloud). Others are not offered a file they cannot open.
 */
const onAppleDevice = (request: FastifyRequest): boolean => /\b(iPhone|iPad|iPod|Macintosh)\b/.test(request.headers["user-agent"] ?? "");

const langOf = (request: FastifyRequest): Lang => pickLang(queryLang(request) ?? formOf(request).lang, request.headers["accept-language"]);

/** The current path with the other language, for the language switch; `saved` keeps the "Saved." notice of that settings section. */
const otherLang = (path: string, lang: Lang, saved?: SettingsSection): string => `${path}?lang=${lang === "ar" ? "en" : "ar"}${saved === undefined ? "" : `&saved=${saved}`}`;

const sendPage = (reply: FastifyReply, status: number, document: string) =>
  reply.code(status).header("content-type", "text/html; charset=utf-8").send(document);

/**
 * The way on from an error: a new recovery link for a link or card that no longer works, and the same page again
 * after our own failure on a page load (a form's path answers only its post, so a failed post gets no link).
 */
export function nextStep(lang: Lang, key: MessageKey, method: string, path: string): NextStep | undefined {
  if (key === "linkExpired") {
    return { href: `/recover?lang=${lang}`, label: t(lang, "askNewLink") };
  }
  if (key === "cardGone") {
    return { href: `/recover?lang=${lang}`, label: t(lang, "restoreCard") };
  }
  if (key === "failed" && method === "GET") {
    return { href: `${path}?lang=${lang}`, label: t(lang, "tryAgain") };
  }
  return undefined;
}

/** An error page: the message as its heading, the way on from it, and a language switch back to the same path. */
function errorPage(lang: Lang, key: MessageKey, message: string, request: FastifyRequest): string {
  const path = request.url.split("?", 1)[0] ?? "/";
  return errorView(lang, message, otherLang(path, lang), nextStep(lang, key, request.method, path));
}

/** Fonts, the logo and the icon change only with a release, and hold no secret: browsers keep them for a week. */
const ASSET_CACHE = "public, max-age=604800";

/** Read once at startup, so a missing file stops the server instead of failing a request (about 0.5 MB in all). */
const FONT_BYTES = new Map([...FONT_FILES].map(([file, path]) => [file, readFileSync(path)]));
const LOGO_SVG = readFileSync(LOGO_SVG_PATH);
const ICON_PNG = readFileSync(ICON_PNG_PATH);

export function recoveryEmail(to: string, link: string): EmailMessage {
  return {
    to,
    subject: "Restore your loyalty card / استعادة بطاقة الولاء",
    text: [
      "Someone asked to restore the loyalty cards that use this email.",
      `To restore them on this phone, open this link within 30 minutes: ${link}`,
      "If you asked more than once, only the link in the newest email works. If you did not ask, ignore this email.",
      "",
      "طلب أحدهم استعادة بطاقات الولاء التي تستخدم هذا البريد.",
      `لاستعادتها على هذا الهاتف، افتح هذا الرابط خلال 30 دقيقة: ${link}`,
      "إذا طلبت أكثر من مرة، فالرابط في أحدث رسالة هو الوحيد الذي يعمل. إذا لم تطلب ذلك، تجاهل هذه الرسالة.",
    ].join("\n"),
  };
}

/** Sent to a card's old recovery email when it is changed or removed, with the undo link; never names the new address. */
export function emailChangedNotice(to: string, storedCafeName: string, link: string): EmailMessage {
  // A name saved before names were kept on one line can still hold a line break, which would start a line of its own here.
  const cafeName = singleLine(storedCafeName);
  return {
    to,
    subject: "Your loyalty card's recovery email was changed / تم تغيير بريد استعادة بطاقة الولاء",
    text: [
      `The recovery email of your loyalty card at ${cafeName} was changed or removed, so this address can no longer restore it.`,
      `If you did not do this, open this link within 7 days to put this address back: ${link}`,
      "Doing so gives you a new card link, and the old links and QR codes stop working. If you made the change, ignore this email.",
      "",
      `تم تغيير بريد الاستعادة لبطاقة الولاء في ${cafeName} أو إزالته، فلم يعد هذا العنوان يستعيدها.`,
      `إذا لم تفعل ذلك، افتح هذا الرابط خلال 7 أيام لإعادة هذا العنوان: ${link}`,
      "سيعطيك ذلك رابطاً جديداً للبطاقة، وتتوقف الروابط ورموز QR القديمة عن العمل. إذا كنت أنت من غيّره، تجاهل هذه الرسالة.",
    ].join("\n"),
  };
}

/** A stored email as the settings page shows it: the local part's first character, then the domain ("r•••@example.com"). */
export const maskEmail = (email: string): string => `${email.slice(0, 1)}•••${email.slice(email.lastIndexOf("@"))}`;

/**
 * The customer-facing pages, server-rendered in Arabic and English without any script: café signup from its counter
 * QR (AC 4, 5), the web card (AC 7, 10), recovery by email (AC 8) and deletion (AC 9). Register at the root, outside
 * /api: these are pages and HTML forms, not the JSON API.
 */
export function customerPages(app: FastifyInstance, options: CustomerPagesOptions, done: (error?: Error) => void): void {
  const { db, secrets } = options;
  const limits = {
    // Generous per address: a café's customers often share its Wi-Fi.
    signupPerIp: new RateLimiter(60, HOUR * 1000),
    // A backstop on cards created per café, counting valid signups only, so junk from a few addresses cannot
    // shut a café's signup page; the per-address limit is the main one.
    signupPerCafe: new RateLimiter(options.limits?.signupPerCafe ?? 1_000, HOUR * 1000),
    cardChangesPerCard: new RateLimiter(20, HOUR * 1000),
    // Each Google save link queues a write to Google with the issuer's shared account and quota.
    googleLinksPerCard: new RateLimiter(20, HOUR * 1000),
    // Each Apple pass download signs a pass.
    applePassesPerCard: new RateLimiter(20, HOUR * 1000),
    recoverPerIp: new RateLimiter(5, HOUR * 1000),
    recoverPerEmail: new RateLimiter(3, HOUR * 1000),
    restorePerIp: new RateLimiter(10, 15 * MINUTE * 1000),
    // Change notices go to an address the card holder typed, never verified: a few an hour per card and address, like
    // recovery mail (keyed with the card, so another card cannot use up the ones a takeover's victim is owed).
    noticesPerCardEmail: new RateLimiter(3, HOUR * 1000),
    // Guesses at the old address of an undo link.
    emailUndoPerIp: new RateLimiter(10, 15 * MINUTE * 1000),
    feedbackPerIp: new RateLimiter(20, HOUR * 1000),
    // Each new stamp picture is drawn (sharp, on the shared thread pool); ones drawn lately are served from memory.
    stampPicturesPerIp: new RateLimiter(300, HOUR * 1000),
  };
  /** Stamp pictures drawn lately, by file name, oldest first. ponytail: one process's memory, 256 pictures (about 10 MB). */
  const stampPictures = new Map<string, Buffer>();
  /** Stamp pictures being drawn, by file name: one drawing per picture, however many ask for it at once. */
  const drawingStampPictures = new Map<string, Promise<Buffer>>();
  /** At most this many pictures are drawn at once (sharp shares libuv's pool with crypto and files); more wait for Google's retry. */
  const MAX_STAMP_DRAWINGS = 4;

  function enforce(limiter: RateLimiter, key: string): void {
    const wait = limiter.hit(key);
    if (wait > 0) {
      throw new PageError(429, "tooMany", { minutes: Math.ceil(wait / 60) });
    }
  }

  /** The café of a signup code; a suspended café's page enrols no one (AC 39), though its counter still syncs. */
  async function cafeByJoinCode(code: string): Promise<{ id: string; name: string } | undefined> {
    if (!joinCodeSchema.safeParse(code).success) {
      return undefined;
    }
    const codeHash = hashToken(code);
    const cafe = await withLookup(db, { secretHash: codeHash }, (trx) =>
      trx.selectFrom("cafes").select(["id", "name", "plan"]).where("join_code_hash", "=", codeHash).executeTakeFirst(),
    );
    if (cafe?.plan === "suspended") {
      throw new PageError(403, "joinPaused", { cafe: cafe.name });
    }
    return cafe === undefined ? undefined : { id: cafe.id, name: cafe.name };
  }

  async function programOf(cafeId: string) {
    return withCafe(db, cafeId, (trx) => trx.selectFrom("loyalty_programs").select(["stamps_required", "reward_name_ar", "reward_name_en"]).executeTakeFirst());
  }

  async function findCard(secret: string) {
    if (!isToken(secret)) {
      return undefined;
    }
    const secretHash = hashToken(secret);
    const card = await withLookup(db, { secretHash }, (trx) =>
      trx
        .selectFrom("cards")
        .select(["id", "cafe_id", "epoch", "stamps", "email", "email_ciphertext", "email_key_id", "offers_opt_in_at", "holder_name"])
        .where("web_secret_hash", "=", secretHash)
        .executeTakeFirst(),
    );
    // `email` is the address as stored encrypted (the clear column only for a card not yet encrypted, migration 0044).
    return card === undefined ? undefined : { ...card, email: readCardEmail(secrets, { cafeId: card.cafe_id, cardId: card.id }, card, app.log) };
  }

  async function cardOrGone(secret: string) {
    const card = await findCard(secret);
    if (card === undefined) {
      throw new PageError(404, "cardGone");
    }
    return card;
  }

  function joinPage(lang: Lang, path: string, cafeName: string, program: Awaited<ReturnType<typeof programOf>>, values: Form, errors: JoinView["errors"]): string {
    return joinView(lang, {
      path,
      cafeName,
      operatorName: options.operatorName,
      program: program === undefined ? undefined : { stampsRequired: program.stamps_required, reward: lang === "ar" ? arabicOr(program.reward_name_ar, program.reward_name_en) : program.reward_name_en },
      formToken: values.form !== undefined && isToken(values.form) ? values.form : newToken(),
      values,
      errors,
      otherLangHref: otherLang(path, lang),
    });
  }

  // 32 KB: a feedback message's 2,000 Arabic characters take about 12 KB once percent-encoded; every other form is far smaller.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 32 * 1024 }, (_request, body, next) => {
    next(null, Object.fromEntries(new URLSearchParams(typeof body === "string" ? body : body.toString("utf8"))));
  });

  // Card and recovery links carry secrets: never cached, never sent on to another site as a referrer (same-origin: only
  // back here, whose logs never record it, so these pages' own posts carry their real Origin), never indexed, no scripts.
  app.addHook("onRequest", (_request, reply, next) => {
    void reply
      .header("cache-control", "no-store")
      .header("referrer-policy", "same-origin")
      .header("x-robots-tag", "noindex, nofollow")
      .header("content-security-policy", CUSTOMER_CSP)
      .header("x-content-type-options", "nosniff");
    next();
  });

  // A customer form is sent from its own page: a post another site makes (sending someone's browser here with values of
  // its choosing) is refused before anything is read. Sec-Fetch-Site says where a request came from; a browser without
  // it falls back to Origin, which these pages' own posts send as PUBLIC_URL's (their same-origin referrer policy). An
  // "null" Origin is refused: a sandboxed or opaque page on another site sends it too.
  const ownOrigin = new URL(options.publicUrl).origin;
  app.addHook("onRequest", (request, _reply, next) => {
    if (request.method !== "POST") {
      next();
      return;
    }
    const site = request.headers["sec-fetch-site"];
    const origin = request.headers.origin;
    const crossSite = site === undefined ? origin !== undefined && origin !== ownOrigin : site !== "same-origin";
    next(crossSite ? new PageError(403, "crossSite") : undefined);
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const lang = langOf(request);
    if (error instanceof PageError) {
      // The message key and the route's pattern only: the address carries the card's secret or a token.
      request.log.info({ status: error.status, key: error.key, method: request.method, route: request.routeOptions.url }, "customer page request refused");
      if (error.status === 429) {
        void reply.header("retry-after", String((Number(error.values.minutes) || 1) * 60));
      }
      const values = error.key === "tooMany" ? { minutes: count(lang, "minutes", Number(error.values.minutes) || 1) } : error.values;
      return sendPage(reply, error.status, errorPage(lang, error.key, t(lang, error.key, values), request));
    }
    const status = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err: error }, "customer page failed");
    } else {
      request.log.info({ status }, "customer page request rejected");
    }
    const key: MessageKey = status >= 500 ? "failed" : status === 404 ? "notFound" : "badRequest";
    return sendPage(reply, status, errorPage(lang, key, t(lang, key), request));
  });

  /** The customer pages' fonts (named in their stylesheet) and logo (their favicon and footer): public, no secrets. */
  app.get(`${FONT_PATH}:file`, { config: { protectedBy: "public" } }, async (request, reply) => {
    const { file } = request.params as { file: string };
    const bytes = FONT_BYTES.get(file);
    if (bytes === undefined) {
      throw new PageError(404, "notFound");
    }
    return reply
      .code(200)
      .header("content-type", file.endsWith(".woff2") ? "font/woff2" : "font/woff")
      .header("cache-control", ASSET_CACHE)
      .send(bytes);
  });

  app.get(LOGO_PATH, { config: { protectedBy: "public" } }, async (_request, reply) => reply.code(200).header("content-type", "image/svg+xml").header("cache-control", ASSET_CACHE).send(LOGO_SVG));
  /** The home-screen icon (the pages' apple-touch-icon): iOS takes no SVG there. */
  app.get(ICON_PATH, { config: { protectedBy: "public" } }, async (_request, reply) => reply.code(200).header("content-type", "image/png").header("cache-control", ASSET_CACHE).send(ICON_PNG));

  /**
   * The "Card deleted" page again, for its language switch: deleting answers its form directly, and this page says only
   * what that answer said, about no card in particular.
   */
  app.get("/deleted", { config: { protectedBy: "public" } }, async (request, reply) => {
    const lang = langOf(request);
    return sendPage(reply, 200, deletedView(lang, otherLang("/deleted", lang)));
  });

  // Bare or truncated paths get a page in the visitor's language rather than the API's JSON 404.
  for (const bare of ["/join", "/c", "/r", "/u"]) {
    app.get(bare, { config: { protectedBy: "public" } }, () => {
      throw new PageError(404, "notFound");
    });
  }

  /** The café's signup page, opened from its counter QR (AC 4). */
  app.get("/join/:code", { config: { protectedBy: "public" } }, async (request, reply) => {
    const { code } = request.params as { code: string };
    const lang = langOf(request);
    const cafe = await cafeByJoinCode(code);
    if (cafe === undefined) {
      throw new PageError(404, "joinGone");
    }
    // Offers start ticked (AC 4); a form sent back with an error keeps the customer's own choice.
    return sendPage(reply, 200, joinPage(lang, `/join/${code}`, cafe.name, await programOf(cafe.id), { offers: "yes" }, {}));
  });

  /**
   * Signup (AC 4, 5). A new number gets a card linked to it; a number already known gets a card linked to it at a
   * café where it has none, and an unlinked card (which works by QR, never by phone number, until the number's card
   * is deleted and it takes the number, card-deletion.ts) where it already has one. Either way the reply is the same
   * redirect to a fresh card, after the same minimum time, and never shows an existing card.
   */
  app.post("/join/:code", { config: { protectedBy: "public" } }, async (request, reply) => {
    const started = Date.now();
    const { code } = request.params as { code: string };
    const lang = langOf(request);
    enforce(limits.signupPerIp, clientKey(request.ip));
    const cafe = await cafeByJoinCode(code);
    if (cafe === undefined) {
      throw new PageError(404, "joinGone");
    }
    const form = formOf(request);
    // The holder's name, shown to the café's staff and on the passes; never logged or audited.
    const holderName = parseHolderName(form.name ?? "");
    // The number joined to the country code field (Lebanon's unless changed; a form from before the field had none),
    // unless typed with a code of its own. A code that is no code is the only error the two fields get.
    const countryCode = parseCountryCode(form.countryCode ?? DEFAULT_COUNTRY_CODE);
    const phone = countryCode === null ? null : normalizePhoneInput(form.phone ?? "", countryCode);
    // The recovery email is optional (AC 8): left empty, the card has none until its settings page adds one.
    const typedEmail = form.email?.trim() ?? "";
    const parsedEmail = typedEmail === "" ? null : ownerEmailSchema.safeParse(typedEmail);
    const errors = {
      ...(holderName === null ? { name: t(lang, "nameInvalid") } : {}),
      ...(countryCode === null ? { countryCode: t(lang, "countryCodeInvalid") } : phone === null ? { phone: t(lang, "phoneInvalid") } : {}),
      ...(parsedEmail === null || parsedEmail.success ? {} : { email: t(lang, "emailInvalid") }),
      ...(form.privacy === "yes" ? {} : { privacy: t(lang, "privacyRequired") }),
    };
    if (holderName === null || phone === null || form.privacy !== "yes" || (parsedEmail !== null && !parsedEmail.success)) {
      // The form comes back with the current notice (and its version in the notice field). A tick given under an older
      // notice is not consent to this one: it is cleared, so the holder accepts what they now read before sending again.
      const kept = shownNoticeVersion(form.notice) === PRIVACY_NOTICE_VERSION ? form : { ...form, privacy: undefined };
      return sendPage(reply, 400, joinPage(lang, `/join/${code}`, cafe.name, await programOf(cafe.id), kept, errors));
    }
    // Keyed by the café found, not the code sent, so random codes cannot fill the limiter and crowd a café out.
    enforce(limits.signupPerCafe, cafe.id);
    const lookup = phoneLookup(secrets, phone);
    // Encrypted whether or not it is stored, so a known number costs the same.
    const encrypted = encryptPhone(secrets, phone);
    // The card's secret comes from the form's one-time value and the number entered: the same form sent twice with the
    // same number (a double tap, a retry on a slow network) lands on the one card it made, and the same form with
    // another number makes another card, so a form value never opens a card someone else signed up with (a page sent
    // again after Back, or a value an attacker chose). Keyed with the pepper, so neither alone gives a card.
    const formValue = form.form !== undefined && isToken(form.form) ? form.form : newToken();
    const webSecret = createHmac("sha256", secrets.phoneLookupPepper).update(`web-secret:v2:${cafe.id}:${formValue}:${lookup.toString("base64url")}`).digest("base64url");
    const webSecretHash = hashToken(webSecret);
    const email = parsedEmail === null ? null : parsedEmail.data;
    const offers = form.offers === "yes";
    await withCafe(db, cafe.id, async (trx) => {
      if ((await trx.selectFrom("cards").select("id").where("web_secret_hash", "=", webSecretHash).executeTakeFirst()) !== undefined) {
        return;
      }
      await setLookup(trx, { secretHash: lookup });
      // Consent times from the database clock, like every other time. Offers only when the box was ticked (AC 4); the
      // card's settings page turns them on and off later. The email is stored as the settings page stores it. The id is
      // made here, not by the database: the address is encrypted for this card of this café (customer-crypto.ts).
      const cardId = randomUUID();
      const card = {
        id: cardId,
        cafe_id: cafe.id,
        web_secret_hash: webSecretHash,
        privacy_accepted_at: now(),
        offers_opt_in_at: offers ? now() : null,
        ...cardEmailColumns(secrets, { cafeId: cafe.id, cardId }, email),
        holder_name: holderName,
        // The notice this form showed (not the current one: a page opened before a deploy shows the older notice), so the
        // Members page knows what the holder agreed the café sees.
        privacy_notice_version: shownNoticeVersion(form.notice),
      };
      // At most two runs of the steps below. The second only follows a run that found the number's card deleted by
      // another request while it waited for that card (the dispute step, or the linked insert whose foreign key finds
      // the number deleted with it): the deletion has committed by then, and the second run sees what it left (the
      // number free here, or its waiting card now the number's, or the number deleted and made again).
      for (let run = 1; run <= 2; run += 1) {
        const inserted = await trx
          .insertInto("customers")
          .values({ phone_lookup: lookup, phone_ciphertext: encrypted.ciphertext, phone_key_id: encrypted.keyId })
          .onConflict((conflict) => conflict.column("phone_lookup").doNothing())
          .returning("id")
          .executeTakeFirst();
        const customer = inserted ?? (await trx.selectFrom("customers").select("id").where("phone_lookup", "=", lookup).executeTakeFirstOrThrow());
        // DO NOTHING on any conflict: this café's linked card for the number, or the same form sent concurrently. In a
        // savepoint: the insert can wait for a deletion of the number's card, which, when no card or claim is left,
        // deletes the number too, and the insert then fails on its foreign key (23503). The first run rolls that back
        // and runs again, which makes the number again; any other error, and that one in the second run, is thrown.
        let created: { id: string } | undefined;
        await sql`SAVEPOINT signup_link`.execute(trx);
        try {
          created = await trx
            .insertInto("cards")
            .values({ ...card, customer_id: customer.id })
            .onConflict((conflict) => conflict.doNothing())
            .returning("id")
            .executeTakeFirst();
          await sql`RELEASE SAVEPOINT signup_link`.execute(trx);
        } catch (error) {
          if (run === 2 || (error as { code?: unknown }).code !== FOREIGN_KEY_VIOLATION) {
            throw error;
          }
          await sql`ROLLBACK TO SAVEPOINT signup_link`.execute(trx);
          await sql`RELEASE SAVEPOINT signup_link`.execute(trx);
          continue;
        }
        if (created === undefined) {
          if ((await trx.selectFrom("cards").select("id").where("web_secret_hash", "=", webSecretHash).executeTakeFirst()) !== undefined) {
            // The same form, sent at the same moment, created the card first.
            return;
          }
          // The number already has a card here, so one of the two may not be the number's owner: that card is not
          // stamped by number (PHONE_DISPUTED), only by its QR, until the café's owner confirms the number is its holder's
          // (members-routes.ts). The minimum signup time hides this extra step (AC 5). This runs before the card below is
          // inserted, whose foreign key locks the customer: this holds the number's card first, and a deletion of that
          // card (card-deletion.ts) then either waits for this request and finds the new card waiting, or has committed
          // already, which shows as no card marked: the run is repeated against what the deletion left. In the other
          // order the two would wait for each other.
          const disputed = await trx
            .updateTable("cards")
            .set({ phone_disputed_at: sql<Date>`coalesce(phone_disputed_at, ${now()})` })
            .where("customer_id", "=", customer.id)
            .returning("id")
            .execute();
          if (disputed.length === 0) {
            if (run === 1) {
              continue;
            }
            // The number's card deleted again during the second run (twice in the milliseconds of one signup): a claim
            // stored now would wait beside a number's card nobody marked, so the owner would never be asked to confirm.
            // The signup fails instead and stores nothing; the customer sends the form again.
            throw new Error("signup found the number's card deleted twice");
          }
          // This card has no number, and remembers which it asked for (the claim): when the number's card is deleted,
          // the oldest waiting card takes the number (card-deletion.ts).
          created = await trx
            .insertInto("cards")
            .values({ ...card, customer_id: null, claimed_customer_id: customer.id })
            .onConflict((conflict) => conflict.doNothing())
            .returning("id")
            .executeTakeFirst();
          if (created === undefined) {
            // The same form, sent at the same moment, created the card first.
            return;
          }
        }
        await audit(trx, { cafeId: cafe.id, actorType: "system", actorId: null, action: "card.created", entityType: "card", entityId: created.id, changes: { source: "customer", offers: offers ? "opted_in" : "not_opted_in" } });
        return;
      }
    });
    request.log.info({ cafeId: cafe.id }, "customer card created");
    await atLeast(started, MIN_SIGNUP_MS);
    return reply.code(303).header("location", `/c/${webSecret}?lang=${lang}`).send();
  });

  /** The web card (AC 7, 10): the signed QR, the stamps, and a link to the card's own settings. */
  app.get("/c/:secret", { config: { protectedBy: "card-secret" } }, async (request, reply) => {
    const { secret } = request.params as { secret: string };
    const lang = langOf(request);
    const card = await cardOrGone(secret);
    const { document, style } = await cardPage(request, lang, secret, card);
    if (style !== undefined) {
      // The card face's own stylesheet (the café's colours) is allowed by its hash too.
      void reply.header("content-security-policy", customerCsp(style));
    }
    return sendPage(reply, 200, document);
  });

  /**
   * The card's settings (AC 8, 9): recovery email, offers and deletion, whose forms post to the card's paths below and
   * come back here. Reached by the card's own secret, like the card and those forms.
   */
  app.get("/c/:secret/settings", { config: { protectedBy: "card-secret" } }, async (request, reply) => {
    const { secret } = request.params as { secret: string };
    const lang = langOf(request);
    const card = await cardOrGone(secret);
    const { saved } = request.query as { saved?: string };
    return sendPage(reply, 200, await settingsPage(lang, secret, card, saved === "email" || saved === "offers" ? saved : undefined, {}, {}));
  });

  async function settingsPage(
    lang: Lang,
    secret: string,
    card: NonNullable<Awaited<ReturnType<typeof findCard>>>,
    saved: SettingsSection | undefined,
    values: { email?: string },
    errors: { email?: string; delete?: string },
  ): Promise<string> {
    const cafe = await withCafe(db, card.cafe_id, (trx) => trx.selectFrom("cafes").select("name").where("id", "=", card.cafe_id).executeTakeFirstOrThrow());
    const path = `/c/${secret}`;
    return cardSettingsView(lang, {
      path,
      cafeName: cafe.name,
      maskedEmail: card.email === null ? null : maskEmail(card.email),
      offersOptedIn: card.offers_opt_in_at !== null,
      saved,
      values,
      errors,
      otherLangHref: otherLang(`${path}/settings`, lang, saved),
    });
  }

  async function cardPage(
    request: FastifyRequest,
    lang: Lang,
    secret: string,
    card: NonNullable<Awaited<ReturnType<typeof findCard>>>,
  ): Promise<{ document: string; style: string | undefined }> {
    const { cafe, program, offers, feedback } = await withCafe(db, card.cafe_id, async (trx) => ({
      cafe: await loadCafeBranding(trx, card.cafe_id),
      program: await trx.selectFrom("loyalty_programs").select(["stamps_required", "reward_name_ar", "reward_name_en"]).executeTakeFirst(),
      offers: await loadCardOffer(trx, card.id),
      feedback: await openFeedbackRequest(trx, card.id),
    }));
    // Medium error correction, so a cracked or smudged phone screen still scans at the counter.
    const qr = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderSVG(signCardQr(secrets, { cardId: card.id, cafeId: card.cafe_id, epoch: card.epoch }), { border: 4, ecc: "M" }))}`;
    const path = `/c/${secret}`;
    const apple = onAppleDevice(request);
    const stampMaskPath = isSilhouetteShape(cafe.stampShape) && cafe.stampMaskHash !== null ? stampMaskPathOf(cafe.stampMaskHash) : null;
    const document = cardView(lang, {
      path,
      cafeName: cafe.name,
      colors: cafe.colors,
      logoPath: cafe.logoHash === null ? null : cafeLogoPath(cafe.logoHash),
      stampShape: cafe.stampShape,
      stampMaskPath,
      holderName: card.holder_name,
      stamps: card.stamps,
      program: program === undefined ? undefined : { stampsRequired: program.stamps_required, reward: lang === "ar" ? arabicOr(program.reward_name_ar, program.reward_name_en) : program.reward_name_en },
      qr,
      // The offer its passes show (AC 14), for a card opted in to offers.
      offer: offers.offer === undefined ? undefined : offerText(lang, offers.offer),
      // The latest visit's feedback page, as on its passes (AC 37), while it still takes a message.
      feedbackHref: feedback === undefined ? undefined : `${FEEDBACK_PATH}${signFeedbackToken(secrets, feedback)}?lang=${lang}`,
      hasEmail: card.email !== null,
      wallet:
        apple && options.apple !== undefined
          ? { kind: "apple", href: `${path}/apple-pass?lang=${lang}` }
          : !apple && options.google !== undefined
            ? { kind: "google", href: `${path}/google-pass?lang=${lang}`, badge: GOOGLE_WALLET_BADGES[lang] }
            : null,
      otherLangHref: otherLang(path, lang),
    });
    return { document, style: cardStyle(cafe.colors, stampMaskPath) };
  }

  /**
   * The card as an Apple Wallet pass (AC 10), for this epoch of the card: the first download records the pass, and
   * later ones give the same pass (same serial number and token) with the current stamps.
   */
  app.get("/c/:secret/apple-pass", { config: { protectedBy: "card-secret" } }, async (request, reply) => {
    const { apple } = options;
    if (apple === undefined) {
      throw new PageError(404, "notFound");
    }
    const { secret } = request.params as { secret: string };
    const card = await cardOrGone(secret);
    enforce(limits.applePassesPerCard, card.id);
    const token = applePassToken(secrets, secret);
    const found = await withCafe(db, card.cafe_id, async (trx) => {
      // The café's row lock (as a shape save, a picture's change and the re-cut take it), before its branding is read: a
      // change on its way commits first and is read here, and one after waits until this pass exists for its triggers to mark.
      await trx.selectFrom("cafes").select("id").where("id", "=", card.cafe_id).forNoKeyUpdate().execute();
      const cafe = await loadCafeBranding(trx, card.cafe_id);
      await trx
        .insertInto("apple_passes")
        .values({ cafe_id: card.cafe_id, card_id: card.id, epoch: card.epoch, auth_token_hash: hashToken(token), layout_version: APPLE_PASS_LAYOUT_VERSION })
        .onConflict((conflict) => conflict.columns(["card_id", "epoch"]).doNothing())
        .execute();
      return {
        pass: await trx.selectFrom("apple_passes").select("id").where("card_id", "=", card.id).where("epoch", "=", card.epoch).executeTakeFirstOrThrow(),
        stamps: (await trx.selectFrom("cards").select("stamps").where("id", "=", card.id).executeTakeFirstOrThrow()).stamps,
        cafe,
        logo: await loadAppleLogo(trx, card.cafe_id),
        stampMask: isSilhouetteShape(cafe.stampShape) ? await loadStampMask(trx, card.cafe_id, cafe.stampShape) : undefined,
        program: await trx.selectFrom("loyalty_programs").select(["stamps_required", "reward_name_ar", "reward_name_en"]).executeTakeFirst(),
        offers: await loadCardOffer(trx, card.id),
        message: await loadCardMessage(trx, card.id),
        feedback: await loadFeedbackRequest(trx, card.id),
      };
    });
    const pkpass = await buildApplePass(apple, options.publicUrl, {
      serialNumber: found.pass.id,
      authenticationToken: token,
      cafeName: found.cafe.name,
      colors: found.cafe.colors,
      stampShape: found.cafe.stampShape,
      stampMask: found.stampMask,
      logo: found.logo,
      holderName: card.holder_name,
      stamps: found.stamps,
      program:
        found.program === undefined
          ? undefined
          : { stampsRequired: found.program.stamps_required, rewardNameAr: arabicOr(found.program.reward_name_ar, found.program.reward_name_en), rewardNameEn: found.program.reward_name_en },
      qr: signCardQr(secrets, { cardId: card.id, cafeId: card.cafe_id, epoch: card.epoch }),
      offers: found.offers,
      message: found.message,
      feedbackUrl: found.feedback === undefined ? undefined : feedbackUrl(options.publicUrl, secrets, found.feedback),
      reviewUrl: found.cafe.reviewUrl,
    });
    request.log.info({ cafeId: card.cafe_id }, "apple pass downloaded");
    return reply.code(200).header("content-type", "application/vnd.apple.pkpass").header("content-disposition", 'attachment; filename="card.pkpass"').send(pkpass);
  });

  /**
   * The card as a Google Wallet loyalty object (AC 10), for this epoch of the card: records the pass and queues its
   * write, so the worker keeps the object current whether or not the customer saves it first (AC 12), then sends the
   * browser to Google's save page.
   */
  app.get("/c/:secret/google-pass", { config: { protectedBy: "card-secret" } }, async (request, reply) => {
    const { google } = options;
    if (google === undefined) {
      throw new PageError(404, "notFound");
    }
    const { secret } = request.params as { secret: string };
    const card = await cardOrGone(secret);
    enforce(limits.googleLinksPerCard, card.id);
    const found = await withCafe(db, card.cafe_id, async (trx) => {
      await trx
        .insertInto("google_passes")
        .values({ cafe_id: card.cafe_id, card_id: card.id, epoch: card.epoch, layout_version: GOOGLE_PASS_LAYOUT_VERSION })
        .onConflict((conflict) => conflict.columns(["card_id", "epoch"]).doNothing())
        .execute();
      const pass = await trx.selectFrom("google_passes").select("id").where("card_id", "=", card.id).where("epoch", "=", card.epoch).executeTakeFirstOrThrow();
      if (options.jobs !== undefined) {
        await queueOne(trx, options.jobs, GOOGLE_PASS_UPDATE_QUEUE, { cafeId: card.cafe_id, passId: pass.id });
      }
      return {
        stamps: (await trx.selectFrom("cards").select("stamps").where("id", "=", card.id).executeTakeFirstOrThrow()).stamps,
        cafe: await loadCafeBranding(trx, card.cafe_id),
        program: await trx.selectFrom("loyalty_programs").select(["stamps_required", "reward_name_ar", "reward_name_en"]).executeTakeFirst(),
      };
    });
    const location = googleSaveUrl(google, options.publicUrl, found.cafe, {
      cafeId: card.cafe_id,
      cardId: card.id,
      epoch: card.epoch,
      holderName: card.holder_name,
      stamps: found.stamps,
      program:
        found.program === undefined
          ? undefined
          : { stampsRequired: found.program.stamps_required, rewardNameAr: arabicOr(found.program.reward_name_ar, found.program.reward_name_en), rewardNameEn: found.program.reward_name_en },
      qr: signCardQr(secrets, { cardId: card.id, cafeId: card.cafe_id, epoch: card.epoch }),
      // Texts are left out of the link (googleSaveUrl); the write queued above adds the offer and the feedback link.
      offer: undefined,
      message: undefined,
      feedbackUrl: undefined,
      look: found.cafe,
    });
    request.log.info({ cafeId: card.cafe_id }, "google pass save link opened");
    return reply.code(303).header("location", location).send();
  });

  // Cafés' own logos, by hash (the Google class and the web card show them).
  registerLogoFiles(app, db, { config: { protectedBy: "public" }, immutable: true });

  /**
   * A picture of a card's stamps, Google's hero image on the pass (stampPicturePath): public, built only from what the
   * address names, which names no card, café or customer. Anything but a picture a card could show is not found,
   * without drawing; a new count or look is a new address, so each one is cached for good. Drawing is limited per
   * address (any colours make a new address); a picture drawn lately is served again without drawing or counting.
   * Addresses under `v3/` are the current layout's; `v2/` and unversioned ones are earlier layouts', still on passes
   * the sweep has not yet moved on: each keeps its layout's drawing (StampLayoutVersion), so a picture cached before a
   * release and one drawn after it at the same address are the same.
   */
  const stampPictureRoute = (version: StampLayoutVersion) => async (request: FastifyRequest, reply: FastifyReply) => {
    const { file: name } = request.params as { file: string };
    const picture = parseStampPicture(name);
    if (picture === undefined) {
      throw new PageError(404, "notFound");
    }
    // Cached and drawn per layout: the same name in two layouts is two pictures.
    const file = `${String(version)}/${name}`;
    let png = stampPictures.get(file);
    if (png === undefined) {
      let drawing = drawingStampPictures.get(file);
      if (drawing === undefined) {
        // Turned away for capacity before counting, so retries while it is busy never use up the address's drawings.
        if (drawingStampPictures.size >= MAX_STAMP_DRAWINGS) {
          void reply.header("retry-after", "5");
          throw new PageError(503, "failed");
        }
        enforce(limits.stampPicturesPerIp, clientKey(request.ip));
        // Reserved before anything is awaited, so a burst of requests for one picture draws it once, within capacity.
        // "From logo" is drawn with the silhouette the address names; any other is not found.
        const { maskHash } = picture;
        const mask = maskHash === undefined ? Promise.resolve(undefined) : findStampMask(db, maskHash);
        // Google's hero image is drawn as Apple's 3x strip (1125 x 369, about Google's 3:1).
        drawing = mask
          .then((found) => {
            if (maskHash !== undefined && found === undefined) {
              throw new PageError(404, "notFound");
            }
            // Every silhouette's address names "logo" (stampPicturePath): a picture's is drawn as "From picture".
            return stampPicturePng(found?.picture === true ? { ...picture, shape: PICTURE_STAMP_SHAPE } : picture, 3, version, found?.stampMask);
          })
          .then((drawn) => {
            stampPictures.set(file, drawn);
            if (stampPictures.size > 256) {
              stampPictures.delete(stampPictures.keys().next().value ?? file);
            }
            return drawn;
          })
          .finally(() => {
            drawingStampPictures.delete(file);
          });
        drawingStampPictures.set(file, drawing);
      }
      png = await drawing;
    }
    return reply.code(200).header("content-type", "image/png").header("cache-control", "public, max-age=31536000, immutable").send(png);
  };
  app.get("/stamps/v3/:file", { config: { protectedBy: "public" } }, stampPictureRoute(3));
  app.get("/stamps/v2/:file", { config: { protectedBy: "public" } }, stampPictureRoute(2));
  app.get("/stamps/:file", { config: { protectedBy: "public" } }, stampPictureRoute(1));

  /** The Google class logo, fetched by Google (public, no secrets). */
  app.get("/wallet/logo.png", { config: { protectedBy: "public" } }, async (_request, reply) => {
    if (options.google === undefined) {
      throw new PageError(404, "notFound");
    }
    return reply.code(200).header("content-type", "image/png").header("cache-control", "public, max-age=86400").send(GOOGLE_LOGO_PNG);
  });

  /** Sets or removes the card's recovery email (AC 8). */
  app.post("/c/:secret/email", { config: { protectedBy: "card-secret" } }, async (request, reply) => {
    const { secret } = request.params as { secret: string };
    const lang = langOf(request);
    const card = await cardOrGone(secret);
    enforce(limits.cardChangesPerCard, card.id);
    // Removing takes its own button: the field starts empty (the stored address is never its value), so an empty Save
    // is a mistake, not a removal.
    const form = formOf(request);
    const parsed = form.remove === "yes" ? null : ownerEmailSchema.safeParse(form.email?.trim() ?? "");
    if (parsed !== null && !parsed.success) {
      return sendPage(reply, 400, await settingsPage(lang, secret, card, undefined, { email: form.email ?? "" }, { email: t(lang, "emailInvalid") }));
    }
    const email = parsed === null ? null : parsed.data;
    const replaced = await withCafe(db, card.cafe_id, async (trx) => {
      // The address it replaces, read under the row lock so two changes at once each tell the one they replaced.
      // Still this link's card once locked: an undo or a restore committed while this waited re-keyed it.
      const old = await trx
        .selectFrom("cards")
        .select(["email", "email_lookup", "email_ciphertext", "email_key_id"])
        .where("id", "=", card.id)
        .where("web_secret_hash", "=", hashToken(secret))
        .forUpdate()
        .executeTakeFirst();
      if (old === undefined) {
        throw new PageError(404, "cardGone");
      }
      const ref = { cafeId: card.cafe_id, cardId: card.id };
      const columns = cardEmailColumns(secrets, ref, email);
      const lookup = columns.email_lookup;
      const changed = old.email_lookup === null ? lookup !== null : lookup?.equals(old.email_lookup) !== true;
      // A real change counts, so the undo link sent for it is ordered after every earlier one (email-undo.ts).
      const { email_change_seq: seq } = await trx
        .updateTable("cards")
        .set({ ...columns, ...(changed ? { email_change_seq: sql<number>`email_change_seq + 1` } : {}) })
        .where("id", "=", card.id)
        .returning("email_change_seq")
        .executeTakeFirstOrThrow();
      await audit(trx, { cafeId: card.cafe_id, actorType: "system", actorId: null, action: email === null ? "card.email_removed" : "card.email_set", entityType: "card", entityId: card.id, changes: { source: "customer" } });
      // The address it replaced, to tell: null also when it cannot be decrypted (logged), and then nobody is told.
      const oldEmail = readCardEmail(secrets, ref, old, request.log);
      if (oldEmail === null || old.email_lookup === null || !changed) {
        return undefined;
      }
      const cafe = await trx.selectFrom("cafes").select("name").where("id", "=", card.cafe_id).executeTakeFirstOrThrow();
      return { email: oldEmail, lookup: old.email_lookup, cafeName: cafe.name, seq };
    });
    request.log.info({ cafeId: card.cafe_id }, "card recovery email changed");
    if (replaced !== undefined && limits.noticesPerCardEmail.hit(`${card.id}:${replaced.lookup.toString("base64url")}`) > 0) {
      request.log.info({ cafeId: card.cafe_id }, "card email change notice skipped: per-card address limit reached");
    } else if (replaced !== undefined) {
      // A leaked card link must not take the card for good (recovery with the new address re-keys it): the old
      // address is told, with a link that puts it back.
      const token = signEmailUndoToken(secrets, { cafeId: card.cafe_id, cardId: card.id, seq: replaced.seq, emailLookup: replaced.lookup });
      const log = request.log;
      options.background.run("card-email-changed-notice", async () => {
        try {
          await options.mailer.send(emailChangedNotice(replaced.email, replaced.cafeName, new URL(`${EMAIL_UNDO_PATH}${token}`, options.publicUrl).toString()));
        } catch (error) {
          log.error({ err: error, cafeId: card.cafe_id }, "card email change notice failed");
          return;
        }
        log.info({ cafeId: card.cafe_id }, "card email change notice sent");
      });
    }
    return reply.code(303).header("location", `/c/${secret}/settings?lang=${lang}&saved=email#email-title`).send();
  });

  /** Opts in to or out of offers, recording when (AC 4), and updates the card's passes. */
  app.post("/c/:secret/offers", { config: { protectedBy: "card-secret" } }, async (request, reply) => {
    const { secret } = request.params as { secret: string };
    const lang = langOf(request);
    const card = await cardOrGone(secret);
    enforce(limits.cardChangesPerCard, card.id);
    const optIn = formOf(request).offers === "yes";
    await withCafe(db, card.cafe_id, async (trx) => {
      // Opting in again keeps the first consent time; opting out clears it.
      await trx
        .updateTable("cards")
        .set({ offers_opt_in_at: optIn ? sql<Date>`coalesce(offers_opt_in_at, now())` : null })
        .where("id", "=", card.id)
        .execute();
      await audit(trx, { cafeId: card.cafe_id, actorType: "system", actorId: null, action: optIn ? "card.offers_opted_in" : "card.offers_opted_out", entityType: "card", entityId: card.id, changes: { source: "customer" } });
      // Opting in or out shows or removes the passes' offer field (cards_touch_offer_passes, migration 0013).
      await queuePassUpdate(trx, options.jobs, card.cafe_id, card.id);
    });
    return reply.code(303).header("location", `/c/${secret}/settings?lang=${lang}&saved=offers#offers-title`).send();
  });

  /**
   * A visit's feedback request from its signed link (AC 37), with its café's name and Google review link and whether it
   * was answered or is closed (FEEDBACK_OPEN_DAYS after the visit, since the link itself never expires); a link that
   * does not verify, or whose card was deleted since (the request went with it), is not found.
   */
  // The clock as each statement runs (not now(), the transaction's start), so the insert below checks it as it writes.
  const feedbackOpen = sql<boolean>`created_at > clock_timestamp() - make_interval(days => ${FEEDBACK_OPEN_DAYS})`;

  /** The card's latest feedback request while it still takes a message (open, unanswered), for the web card's link. */
  async function openFeedbackRequest(trx: Transaction<Database>, cardId: string) {
    const latest = await loadFeedbackRequest(trx, cardId);
    if (latest === undefined) {
      return undefined;
    }
    const open = await trx
      .selectFrom("feedback_requests")
      .select("id")
      .where("id", "=", latest.requestId)
      .where(feedbackOpen)
      .where((outer) => outer.not(outer.exists(outer.selectFrom("feedback").select("feedback.id").whereRef("feedback.request_id", "=", "feedback_requests.id"))))
      .executeTakeFirst();
    return open === undefined ? undefined : latest;
  }
  async function feedbackRequest(token: string) {
    const ids = verifyFeedbackToken(secrets, token);
    const found =
      ids === null
        ? undefined
        : await withCafe(db, ids.cafeId, async (trx) => {
            const request = await trx
              .selectFrom("feedback_requests")
              .select(["id", sql<boolean>`NOT ${feedbackOpen}`.as("closed")])
              .where("id", "=", ids.requestId)
              .executeTakeFirst();
            if (request === undefined) {
              return undefined;
            }
            return {
              cafe: await trx.selectFrom("cafes").select(["name", "google_review_url"]).where("id", "=", ids.cafeId).executeTakeFirstOrThrow(),
              answered: (await trx.selectFrom("feedback").select("id").where("request_id", "=", request.id).executeTakeFirst()) !== undefined,
              closed: request.closed,
            };
          });
    if (ids === null || found === undefined) {
      throw new PageError(404, "notFound");
    }
    return { ...ids, ...found };
  }

  const feedbackPage = (lang: Lang, token: string, found: Awaited<ReturnType<typeof feedbackRequest>>, state: FeedbackView["state"], message = "", error?: string) => {
    const path = `${FEEDBACK_PATH}${token}`;
    return feedbackView(lang, { path, cafeName: found.cafe.name, reviewUrl: found.cafe.google_review_url, state, message, error, otherLangHref: otherLang(path, lang) });
  };

  app.get(`${FEEDBACK_PATH}:token`, { config: { protectedBy: "link-token" } }, async (request, reply) => {
    const { token } = request.params as { token: string };
    const lang = langOf(request);
    const found = await feedbackRequest(token);
    const sent = (request.query as { sent?: unknown } | undefined)?.sent === "1";
    if (!found.answered && found.closed) {
      return sendPage(reply, 410, feedbackPage(lang, token, found, "closed"));
    }
    return sendPage(reply, 200, feedbackPage(lang, token, found, found.answered ? (sent ? "sent" : "done") : "form"));
  });

  /** Sends the customer's private message to the café's inbox, once per request (AC 37). */
  app.post(`${FEEDBACK_PATH}:token`, { config: { protectedBy: "link-token" } }, async (request, reply) => {
    const { token } = request.params as { token: string };
    const lang = langOf(request);
    enforce(limits.feedbackPerIp, clientKey(request.ip));
    const found = await feedbackRequest(token);
    if (found.answered) {
      return sendPage(reply, 200, feedbackPage(lang, token, found, "done"));
    }
    if (found.closed) {
      return sendPage(reply, 410, feedbackPage(lang, token, found, "closed"));
    }
    // One line ending, and no NUL (which a text column refuses).
    const message = (formOf(request).message ?? "").replace(/\r\n?/g, "\n").replaceAll("\0", "").trim();
    // Counted in code points, as the column's check counts them.
    const error = message === "" ? t(lang, "feedbackEmpty") : Array.from(message).length > FEEDBACK_MAX_LENGTH ? t(lang, "feedbackTooLong") : undefined;
    if (error !== undefined) {
      return sendPage(reply, 400, feedbackPage(lang, token, found, "form", message, error));
    }
    // Only while the request is still open as it is written, so one that closes after the check above takes nothing.
    const inserted = await withCafe(db, found.cafeId, (trx) =>
      trx
        .insertInto("feedback")
        .columns(["cafe_id", "request_id", "message"])
        .expression((eb) =>
          eb.selectFrom("feedback_requests").select(["cafe_id", "id", sql<string>`${message}::text`.as("message")]).where("id", "=", found.requestId).where(feedbackOpen),
        )
        .onConflict((conflict) => conflict.column("request_id").doNothing())
        .executeTakeFirstOrThrow(),
    );
    if (inserted.numInsertedOrUpdatedRows === 0n) {
      // Nothing written: another message for this visit came first, or the request closed since the check above.
      const now = await feedbackRequest(token);
      return now.answered ? sendPage(reply, 200, feedbackPage(lang, token, now, "done")) : sendPage(reply, 410, feedbackPage(lang, token, now, "closed"));
    }
    request.log.info({ cafeId: found.cafeId }, "feedback received");
    return reply.code(303).header("location", `${FEEDBACK_PATH}${token}?lang=${lang}&sent=1`).send();
  });

  /** Deletes the card, and the phone number with it if no café has another card or claim for it (AC 9). */
  app.post("/c/:secret/delete", { config: { protectedBy: "card-secret" } }, async (request, reply) => {
    const started = Date.now();
    const { secret } = request.params as { secret: string };
    const lang = langOf(request);
    const card = await cardOrGone(secret);
    if (formOf(request).confirm !== "yes") {
      return sendPage(reply, 400, await settingsPage(lang, secret, card, undefined, {}, { delete: t(lang, "deleteConfirmRequired") }));
    }
    await withCafe(db, card.cafe_id, (trx) => deleteCard(trx, card));
    request.log.info({ cafeId: card.cafe_id }, "customer card deleted");
    await atLeast(started, MIN_DELETE_MS);
    return sendPage(reply, 200, deletedView(lang, otherLang("/deleted", lang)));
  });

  function recoverPage(lang: Lang, sent: boolean, error?: string, email?: string): string {
    return recoverView(lang, sent, error, otherLang("/recover", lang), email);
  }

  app.get("/recover", { config: { protectedBy: "public" } }, async (request, reply) => sendPage(reply, 200, recoverPage(langOf(request), false)));

  async function sendRecovery(email: string, log: FastifyBaseLogger): Promise<void> {
    const lookup = emailLookup(secrets, email);
    const cards = await withLookup(db, { secretHash: lookup }, (trx) => trx.selectFrom("cards").select("cafe_id").where("email_lookup", "=", lookup).execute());
    if (cards.length === 0) {
      log.info("card recovery requested for an email no card uses");
      return;
    }
    const token = newToken();
    await withLookup(
      db,
      { secretHash: lookup },
      async (trx) => {
        // One row per email: a new link replaces the old one, even when two requests race.
        const values = { token_hash: hashToken(token), expires_at: secondsFromNow(RECOVERY_TOKEN_TTL_SECONDS) };
        await trx
          .insertInto("customer_recovery_tokens")
          .values({ email_lookup: lookup, ...values })
          .onConflict((conflict) => conflict.column("email_lookup").doUpdateSet(values))
          .execute();
      },
      "read write",
    );
    try {
      await options.mailer.send(recoveryEmail(email, new URL(`/r/${token}`, options.publicUrl).toString()));
    } catch (error) {
      log.error({ err: error, cafeIds: cards.map((card) => card.cafe_id) }, "card recovery email failed");
      return;
    }
    log.info({ cafeIds: cards.map((card) => card.cafe_id) }, "card recovery email sent");
  }

  /**
   * Starts a recovery. The reply is the same whether or not a card uses the email, and it is sent before any lookup
   * (AC 8, like AC 16 for owners); the lookup and the email run afterwards.
   */
  app.post("/recover", { config: { protectedBy: "public" } }, async (request, reply) => {
    const lang = langOf(request);
    enforce(limits.recoverPerIp, clientKey(request.ip));
    const typed = formOf(request).email ?? "";
    const parsed = ownerEmailSchema.safeParse(typed);
    if (!parsed.success) {
      return sendPage(reply, 400, recoverPage(lang, false, t(lang, "emailInvalid"), typed));
    }
    const log = request.log;
    // Over the per-email limit the reply stays the same and nothing is sent, so nobody can lock a victim out of
    // recovery by asking for their email three times.
    if (limits.recoverPerEmail.hit(parsed.data) > 0) {
      log.info("card recovery email skipped: per-email limit reached");
    } else {
      options.background.run("card-recovery-email", () => sendRecovery(parsed.data, log));
    }
    return sendPage(reply, 200, recoverPage(lang, true));
  });

  async function liveRecovery(token: string): Promise<boolean> {
    if (!isToken(token)) {
      return false;
    }
    const tokenHash = hashToken(token);
    const found = await withLookup(db, { secretHash: tokenHash }, (trx) =>
      trx.selectFrom("customer_recovery_tokens").select("id").where("token_hash", "=", tokenHash).where("expires_at", ">", now()).executeTakeFirst(),
    );
    return found !== undefined;
  }

  /** The recovery link opens a page with buttons, so a mail scanner fetching the link cannot use it up. */
  app.get("/r/:token", { config: { protectedBy: "link-token" } }, async (request, reply) => {
    const { token } = request.params as { token: string };
    const lang = langOf(request);
    if (!(await liveRecovery(token))) {
      throw new PageError(410, "linkExpired");
    }
    const path = `/r/${token}`;
    return sendPage(reply, 200, restoreView(lang, path, otherLang(path, lang)));
  });

  /**
   * Uses a recovery link once: restore gives every card with that email a new epoch and a new web link, so the old
   * QR codes and links stop working and the old Apple pass is pushed voided and the old Google object written INACTIVE
   * (AC 8); delete removes those cards, their
   * passes and registrations, and any phone number left without a card (AC 9). All in one transaction across the
   * customer's cafés.
   */
  app.post("/r/:token", { config: { protectedBy: "link-token" } }, async (request, reply) => {
    const { token } = request.params as { token: string };
    const lang = langOf(request);
    enforce(limits.restorePerIp, clientKey(request.ip));
    const form = formOf(request);
    const action = form.action === "delete" ? "delete" : "restore";
    if (!isToken(token)) {
      throw new PageError(410, "linkExpired");
    }
    // Deleting every card cannot be undone: without the ticked box, the page asks again and the link stays unused.
    if (action === "delete" && form.confirm !== "yes") {
      if (!(await liveRecovery(token))) {
        throw new PageError(410, "linkExpired");
      }
      const path = `/r/${token}`;
      return sendPage(reply, 400, restoreView(lang, path, otherLang(path, lang), t(lang, "deleteConfirmRequired")));
    }
    const tokenHash = hashToken(token);
    const restored = await withLookup(
      db,
      { secretHash: tokenHash },
      async (trx) => {
        const used = await trx
          .deleteFrom("customer_recovery_tokens")
          .where("token_hash", "=", tokenHash)
          .where("expires_at", ">", now())
          .returning("email_lookup")
          .executeTakeFirst();
        if (used === undefined) {
          throw new PageError(410, "linkExpired");
        }
        await setLookup(trx, { secretHash: used.email_lookup });
        const cards = await trx.selectFrom("cards").select(["id", "cafe_id"]).where("email_lookup", "=", used.email_lookup).execute();
        if (cards.length === 0) {
          // The email was removed or its cards deleted since the link was sent; rolling back keeps nothing used.
          throw new PageError(410, "linkExpired");
        }
        const results: { cafeName: string; secret: string; cafeId: string }[] = [];
        for (const card of cards) {
          // The café ids come from the customer's own cards, reached through the link they just proved.
          await useCafe(trx, card.cafe_id);
          if (action === "delete") {
            await deleteCard(trx, card);
            continue;
          }
          const secret = newToken();
          await trx
            .updateTable("cards")
            .set({ epoch: sql<number>`epoch + 1`, web_secret_hash: hashToken(secret) })
            .where("id", "=", card.id)
            .execute();
          await audit(trx, { cafeId: card.cafe_id, actorType: "system", actorId: null, action: "card.restored", entityType: "card", entityId: card.id, changes: { source: "customer" } });
          // The old phone's pass fetches itself again and finds itself voided (AC 8).
          await queuePassUpdate(trx, options.jobs, card.cafe_id, card.id);
          const cafe = await trx.selectFrom("cafes").select("name").where("id", "=", card.cafe_id).executeTakeFirstOrThrow();
          results.push({ cafeName: cafe.name, secret, cafeId: card.cafe_id });
        }
        return { cafeIds: cards.map((card) => card.cafe_id), results };
      },
      "read write",
    );
    request.log.info({ cafeIds: restored.cafeIds, action }, action === "delete" ? "customer cards deleted by recovery link" : "customer cards restored");
    if (action === "delete") {
      return sendPage(reply, 200, deletedView(lang, otherLang("/deleted", lang)));
    }
    const [only] = restored.results;
    if (restored.results.length === 1 && only !== undefined) {
      // One card: straight to it, so the new link is what the browser keeps.
      return reply.code(303).header("location", `/c/${only.secret}?lang=${lang}`).send();
    }
    // This page is the only place the new links appear and cannot be loaded again, so it has no language switch.
    // Two cards at one café (a phone-linked and an unlinked one) get numbered names.
    const seen = new Map<string, number>();
    const labelled = restored.results.map((result) => {
      const index = (seen.get(result.cafeName) ?? 0) + 1;
      seen.set(result.cafeName, index);
      return { ...result, label: index === 1 ? result.cafeName : `${result.cafeName} (${String(index)})` };
    });
    return sendPage(
      reply,
      200,
      restoredView(
        lang,
        labelled.map((result) => ({ href: `/c/${result.secret}?lang=${lang}`, label: result.label })),
      ),
    );
  });

  /**
   * Whether an undo voided a link's change count. An undo voids the links of the changes after the one its link was
   * sent for, made before it: they went to addresses set after the one put back, so the address set first keeps the
   * card, whichever link is used first. Every undo's range is kept on its own (email_undo_voided, migration 0019).
   */
  const undoVoided = (seq: number) => sql<boolean>`email_undo_voided @> ${seq}::int4`.as("voided");

  /**
   * The undo link from a card's email change notice; one that does not verify or has expired, whose card is gone, or that
   * an undo voided is gone. One whose card uses the old address again still works (a new link again, as /recover would
   * give that address), so whoever set it back cannot make the old address's link look used.
   */
  async function undoToken(token: string) {
    const verified = verifyEmailUndoToken(secrets, token);
    const card =
      verified === null
        ? undefined
        : await withCafe(db, verified.cafeId, (trx) =>
            trx.selectFrom("cards").select(undoVoided(verified.seq)).where("id", "=", verified.cardId).executeTakeFirst(),
          );
    if (verified === null || card === undefined || card.voided) {
      throw new PageError(410, "linkExpired");
    }
    return verified;
  }

  /** Asks for the old address, so a mail scanner fetching the link cannot use it. */
  app.get(`${EMAIL_UNDO_PATH}:token`, { config: { protectedBy: "link-token" } }, async (request, reply) => {
    const { token } = request.params as { token: string };
    const lang = langOf(request);
    await undoToken(token);
    const path = `${EMAIL_UNDO_PATH}${token}`;
    return sendPage(reply, 200, undoEmailView(lang, path, undefined, otherLang(path, lang)));
  });

  /**
   * Puts the card's old recovery email back, given that address, unless the card already uses it: like a restore, a
   * new epoch and web link, so whoever changed the email (and any recovery they ran with it) loses the card.
   */
  app.post(`${EMAIL_UNDO_PATH}:token`, { config: { protectedBy: "link-token" } }, async (request, reply) => {
    const { token } = request.params as { token: string };
    const lang = langOf(request);
    enforce(limits.emailUndoPerIp, clientKey(request.ip));
    const ids = await undoToken(token);
    const path = `${EMAIL_UNDO_PATH}${token}`;
    const typed = formOf(request).email ?? "";
    const parsed = ownerEmailSchema.safeParse(typed);
    const lookup = parsed.success ? emailLookup(secrets, parsed.data) : undefined;
    if (!parsed.success || lookup === undefined || !ids.isFor(lookup)) {
      return sendPage(reply, 400, undoEmailView(lang, path, t(lang, parsed.success ? "undoWrongEmail" : "emailInvalid"), otherLang(path, lang), typed));
    }
    const secret = newToken();
    await withCafe(db, ids.cafeId, async (trx) => {
      const card = await trx
        .selectFrom("cards")
        .select(["email_change_seq", undoVoided(ids.seq)])
        .where("id", "=", ids.cardId)
        .forUpdate()
        .executeTakeFirst();
      if (card === undefined || card.voided) {
        throw new PageError(410, "linkExpired");
      }
      // Counts as a change, and voids the links of the changes since the one this link was sent for.
      const seq = card.email_change_seq + 1;
      await trx
        .updateTable("cards")
        .set({
          ...cardEmailColumns(secrets, { cafeId: ids.cafeId, cardId: ids.cardId }, parsed.data),
          epoch: sql<number>`epoch + 1`,
          web_secret_hash: hashToken(secret),
          email_change_seq: seq,
          // Adds this undo's own range (the counts between its link's and its own), never widening an earlier one.
          email_undo_voided: sql<string>`email_undo_voided + int4multirange(int4range(${ids.seq}::int4, ${seq}::int4, '()'))`,
        })
        .where("id", "=", ids.cardId)
        .execute();
      await audit(trx, { cafeId: ids.cafeId, actorType: "system", actorId: null, action: "card.email_change_undone", entityType: "card", entityId: ids.cardId, changes: { source: "customer" } });
      // The other phone's pass fetches itself again and finds itself voided, as after a restore.
      await queuePassUpdate(trx, options.jobs, ids.cafeId, ids.cardId);
    });
    request.log.info({ cafeId: ids.cafeId }, "card email change undone");
    return reply.code(303).header("location", `/c/${secret}?lang=${lang}`).send();
  });

  done();
}
