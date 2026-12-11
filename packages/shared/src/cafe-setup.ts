import { z } from "zod";
import { apiMessage, apiText } from "./api-messages.js";
import { cafePlanSchema, cardColorsShapeSchema, logoHashSchema, stampShapeShapeSchema } from "./admin.js";
import { DEFAULT_CARD_COLORS } from "./card-colors.js";
import { WIN_BACK_MAX_COOLDOWN_DAYS, WIN_BACK_OFFER_DAYS } from "./campaigns.js";
import { singleLine } from "./holder-name.js";
import { centsSchema } from "./money.js";
import { syncSignatureSchema } from "./sync.js";

const id = z.uuid().transform((value) => value.toLowerCase());
/** A name on one line (singleLine): no line breaks, control or invisible format characters reach what is stored. */
const text = (max: number) =>
  z
    .string()
    .transform(singleLine)
    .pipe(z.string().min(1, apiText("Fill this in.")).max(max, apiMessage("Use at most {max} characters.", { max })));
const timestamp = z.iso.datetime({ offset: false });
/** An Arabic name the café may leave out: blank ("") means none, stored as NULL and shown in English (`arabicOr`). */
const optionalArabic = (max: number) =>
  z
    .string()
    .transform(singleLine)
    .pipe(z.string().max(max, apiMessage("Use at most {max} characters.", { max })));

/** The Arabic name to show: the café's own, or the English one when it left the Arabic out (null or blank). */
export function arabicOr(ar: string | null | undefined, en: string): string {
  return ar === null || ar === undefined || ar.trim() === "" ? en : ar;
}

/** Changes to a request object must name at least one field. */
const atLeastOneField = (value: Record<string, unknown>) => Object.values(value).some((entry) => entry !== undefined);

/** The least a discounted price may be, as a percentage over cost (AC 35). */
export const minMarginPercentSchema = z.int(apiText("Use a whole percentage.")).min(0, apiText("Use 0% or more.")).max(1000, apiText("Use at most 1000%."));

/** A campaign's or win-back offer's discount: percent off each eligible unit (1-100), or a fixed amount off each, in cents. */
export const discountSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("percent"), value: z.int(apiText("Use a whole percentage.")).min(1, apiText("Use 1% to 100%.")).max(100, apiText("Use 1% to 100%.")) }),
  z.object({ kind: z.literal("amount"), value: centsSchema.min(1, apiText("Use an amount of $0.01 or more.")) }),
]);

/**
 * The café's win-back offer (AC 36): the discount a lapsed card gets on its next visit (null: no offer), and the
 * cool-down in days before a card can get it again, at least the WIN_BACK_OFFER_DAYS an offer lasts.
 */
export const winBackSettingsSchema = z.object({
  discount: discountSchema.nullable(),
  cooldownDays: z
    .int(apiText("Use a whole number of days."))
    .min(WIN_BACK_OFFER_DAYS, apiMessage("Use at least {days} days, how long an offer lasts.", { days: WIN_BACK_OFFER_DAYS }))
    .max(WIN_BACK_MAX_COOLDOWN_DAYS, apiMessage("Use at most {days} days.", { days: WIN_BACK_MAX_COOLDOWN_DAYS })),
});

/** A path segment of a Maps place link (a name with + for spaces, percent-encoded when not ASCII, or "@33.89,35.50,17z"). */
const PLACE_SEGMENT = String.raw`[\w@,.!=+:;~%-]+`;
const MAPS_PLACE = new RegExp(String.raw`^/maps/place(/${PLACE_SEGMENT})+/?$`);
/**
 * Where Google Business Profile's review links point, and the paths they take there: its short link, the
 * write-a-review page, and a Maps place. Exact hosts and an allowed path shape only, so no site that serves other
 * people's content (Sites, Forms), lookalike domain or other Google page (its /url and /amp/s/ redirectors) passes.
 */
const GOOGLE_REVIEW_PATHS = new Map<string, RegExp>([
  ["g.page", /^\/(r\/)?[\w-]+(\/review)?\/?$/],
  ["search.google.com", /^\/local\/writereview\/?$/],
  ["maps.app.goo.gl", /^\/[\w-]+\/?$/],
  ["www.google.com", MAPS_PLACE],
  ["google.com", MAPS_PLACE],
  ["maps.google.com", MAPS_PLACE],
]);

/**
 * The café's Google review link (AC 37), as Google Business Profile gives it ("Ask for reviews"): an https link on a
 * Google host. An empty value removes it (null).
 */
export const googleReviewUrlSchema = z
  .string()
  .trim()
  .max(500, apiMessage("Use at most {max} characters.", { max: 500 }))
  .transform((value, context) => {
    if (value === "") {
      return null;
    }
    // https, a bare host (no user name or other port), then an optional path, query or fragment without spaces.
    const parts = /^https:\/\/([a-z0-9.-]+)(?::443)?([/?#]\S*)?$/i.exec(value);
    const host = parts?.[1]?.toLowerCase();
    const rest = parts?.[2] ?? "";
    // Browsers resolve dot segments in a path before they send it, a backslash counting as a slash and %2e as a dot
    // (/x/../url, /.\url and /%2e%2e/url reach Google's /url redirector), and review links use none of them, so a
    // path with any is refused: the path checked against the host's shape is then the one the browser requests.
    const path = rest.split(/[?#]/, 1)[0] ?? "";
    const plainPath = !/\\|%2e/i.test(path) && !path.split("/").some((segment) => segment === "." || segment === "..");
    if (host !== undefined && plainPath && GOOGLE_REVIEW_PATHS.get(host)?.test(path) === true) {
      // The scheme and host in lower case, as the database's check expects.
      return `https://${host}${rest}`;
    }
    context.addIssue({ code: "custom", message: apiText("Paste the review link from your Google Business Profile, such as https://g.page/r/…/review.") });
    return z.NEVER;
  });

export const cafeUpdateSchema = z
  .object({ name: text(120).optional(), minMarginPercent: minMarginPercentSchema.optional(), googleReviewUrl: googleReviewUrlSchema.optional() })
  .refine(atLeastOneField, apiText("Change at least one field."));

export const loyaltyProgramSchema = z.object({
  stampsRequired: z.int().min(1, apiText("Use at least 1 stamp.")).max(50, apiText("Use at most 50 stamps.")),
  rewardNameAr: optionalArabic(80),
  rewardNameEn: text(80),
});

const orderTypeFields = {
  nameAr: optionalArabic(60),
  nameEn: text(60),
  /** USD in integer cents. */
  priceCents: centsSchema,
  costCents: centsSchema,
  stampsEarned: z.int().min(0, apiText("Use 0 to 10 stamps.")).max(10, apiText("Use 0 to 10 stamps.")),
  active: z.boolean(),
};

export const orderTypeCreateSchema = z.object({ ...orderTypeFields, active: orderTypeFields.active.default(true) });
export const orderTypeUpdateSchema = z.object(orderTypeFields).partial().refine(atLeastOneField, apiText("Change at least one field."));
// In a response, names are what is stored: the clean-up and the "not empty" rule are for writes only, so a name saved
// before them (one that singleLine would empty, for example) never makes a client refuse the whole response.
const storedProgramSchema = loyaltyProgramSchema.extend({ rewardNameAr: z.string(), rewardNameEn: z.string() });
export const orderTypeSchema = z.object({ id: z.uuid(), ...orderTypeFields, nameAr: z.string(), nameEn: z.string() });

/** Everything the dashboard's café setup screen shows. */
export const cafeSetupSchema = z.object({
  cafe: z.object({
    id: z.uuid(),
    name: z.string(),
    catalogVersion: z.int(),
    minMarginPercent: z.int(),
    winBack: winBackSettingsSchema,
    // Defaults for a server from before Step 14 (a rollback), which sends none.
    googleReviewUrl: z.string().nullable().default(null),
    // Set by the operator (AC 39); defaults for a server from before Step 15.
    plan: cafePlanSchema.default("pilot"),
    // First-run setup (D1, D22): when the wizard was finished or skipped, and when the signup QR was first printed.
    // A server from before them sends neither: no wizard and no checklist then (undefined), rather than either again.
    setupFinishedAt: timestamp.nullable().optional(),
    signupQrPrintedAt: timestamp.nullable().default(null),
    // The card's colours (set by the operator) and logo (null: the product's); defaults for a server from before them.
    cardColors: cardColorsShapeSchema.default({ ...DEFAULT_CARD_COLORS }),
    logoHash: logoHashSchema.nullable().default(null),
    // The logo's silhouette for "From logo" stamps (null: none, so the option is not offered).
    stampMaskHash: logoHashSchema.nullable().default(null),
    /** The silhouette of the café's "From picture" picture (by its own hash), or null without one. */
    pictureMaskHash: logoHashSchema.nullable().default(null),
    // The stamp shape (the owner or the operator); the default for a server from before it.
    stampShape: stampShapeShapeSchema,
  }),
  program: storedProgramSchema.nullable(),
  orderTypes: z.array(orderTypeSchema),
});

export const STAFF_PIN_MIN_LENGTH = 6;
export const STAFF_PIN_MAX_LENGTH = 12;

function isEasyPin(pin: string): boolean {
  const digits = Array.from(pin, Number);
  const steps = new Set(digits.slice(1).map((digit, index) => (digit - (digits[index] ?? 0) + 10) % 10));
  // One repeated digit (111111) or one constant step up or down (123456, 987654, 890123).
  return steps.size === 1 && [0, 1, 9].includes([...steps][0] ?? -1);
}

/** A barista's PIN: 6 to 12 digits, not a repeated digit or a straight run (AC 19). */
export const staffPinSchema = z
  .string()
  // abort: a PIN of the wrong shape gets only this message, not also the guessability one.
  .regex(new RegExp(`^\\d{${String(STAFF_PIN_MIN_LENGTH)},${String(STAFF_PIN_MAX_LENGTH)}}$`), { message: apiText("Use 6 to 12 digits."), abort: true })
  .refine((pin) => !isEasyPin(pin), apiText("Choose a PIN that is harder to guess than a repeated digit or a straight run such as 123456."));

export const staffCreateSchema = z.object({ name: text(60), pin: staffPinSchema });
export const staffUpdateSchema = z.object({ name: text(60).optional(), pin: staffPinSchema.optional() }).refine(atLeastOneField, apiText("Change at least one field."));
export const staffMemberSchema = z.object({ id: z.uuid(), name: z.string(), revoked: z.boolean(), createdAt: timestamp });
export const staffListSchema = z.object({ staff: z.array(staffMemberSchema) });

/** Crockford base32: no I, L, O or U, so a typed code is never ambiguous. */
export const PAIRING_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Characters of a pairing code: a 4-character lookup part, then an 8-character secret part (40 bits, AC 17). */
export const PAIRING_CODE_LENGTH = 12;
export const PAIRING_CODE_LOOKUP_LENGTH = 4;

const PAIRING_CODE_FORMAT = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${String(PAIRING_CODE_LENGTH)}}$`);

/**
 * A typed or scanned pairing code in canonical form (12 upper-case Crockford characters), or null. Spaces and
 * dashes are ignored, case does not matter, and O, I and L are read as 0, 1 and 1.
 */
export function normalizePairingCode(input: string): string | null {
  const code = input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return PAIRING_CODE_FORMAT.test(code) ? code : null;
}

/** A canonical pairing code shown in groups of four: `ABCD-EFGH-JKMN`. */
export const formatPairingCode = (code: string): string => code.match(/.{1,4}/g)?.join("-") ?? code;

export const pairingCodeCreateSchema = z.object({ deviceName: text(60) });
export const pairingCodeSchema = z.object({
  id: z.uuid(),
  deviceName: z.string(),
  /** Formatted for reading out: `ABCD-EFGH-JKMN`. */
  code: z.string(),
  /** The counter app's pairing page with the code in its fragment, for the QR. */
  pairingUrl: z.url(),
  expiresAt: timestamp,
});
export const deviceSchema = z.object({ id: z.uuid(), name: z.string(), pairedAt: timestamp, lastSeenAt: timestamp, revoked: z.boolean() });
export const devicesSchema = z.object({
  devices: z.array(deviceSchema),
  /** Open codes, without the code itself (shown once, when created). */
  pairingCodes: z.array(z.object({ id: z.uuid(), deviceName: z.string(), expiresAt: timestamp })),
  /** The counter app's address, for a paired phone to find it again (the pairing QR opens it only once). */
  counterUrl: z.url(),
});

const base64url = (length: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${String(length)}}$`), apiText("Not a valid key."));

/** The device's ECDSA P-256 public key, as WebCrypto exports it to JWK; other members are dropped. */
export const devicePublicKeySchema = z.object({ kty: z.literal("EC"), crv: z.literal("P-256"), x: base64url(43), y: base64url(43) });

/**
 * A device pairing again (after 7 days offline, a revocation or a lost pairing response) proves it held one of its
 * old keys, so it keeps its device id and the events it queued under that id still sync (AC 18).
 */
export const previousDeviceSchema = z.object({ deviceId: id, keyId: id, signature: syncSignatureSchema });

export const pairRequestSchema = z.object({
  code: z.string().max(40).transform((value, context) => {
    const code = normalizePairingCode(value);
    if (code === null) {
      context.addIssue({ code: "custom", message: apiText("Enter the 12-character code shown on the owner's dashboard.") });
      return z.NEVER;
    }
    return code;
  }),
  publicKey: devicePublicKeySchema,
  previous: previousDeviceSchema.optional(),
});

export const DEVICE_PAIR_PROOF_PREFIX = "cafe-loyalty/device-pair-proof/v1\n";

/**
 * The bytes an old device key signs to carry its device id over to a new key: bound to that new key and to the
 * pairing code (canonical form, as normalizePairingCode gives it), which works once, so a captured proof cannot be
 * used again with another code or key.
 */
export const devicePairProofPayload = (code: string, previous: { deviceId: string; keyId: string }, publicKey: DevicePublicKeyJwk): string =>
  `${DEVICE_PAIR_PROOF_PREFIX}${code}\n${previous.deviceId.toLowerCase()}\n${previous.keyId.toLowerCase()}\n${publicKey.x}\n${publicKey.y}`;

/**
 * Header on every counter request: when the counter build was made (ISO 8601, UTC). The API serves new actions only
 * to builds made within COUNTER_SUPPORT_DAYS of the server's own release and answers CLIENT_TOO_OLD (426) otherwise;
 * pairing, renewing the token and syncing the queue work from any build, so an old counter can always drain (AC 26).
 */
export const COUNTER_BUILT_AT_HEADER = "x-counter-built-at";
export const COUNTER_SUPPORT_DAYS = 14;

const deviceToken = { accessToken: z.string(), accessTokenExpiresAt: timestamp };

/**
 * Pairing is not idempotent: the code is used up by the first success. If the response is lost, the counter asks
 * for a new code instead of retrying (the owner can remove the half-paired device from the dashboard).
 */
export const pairResponseSchema = z.object({
  deviceId: z.uuid(),
  keyId: z.uuid(),
  deviceName: z.string(),
  cafe: z.object({ id: z.uuid(), name: z.string() }),
  ...deviceToken,
});

export const DEVICE_TOKEN_SIGNING_PREFIX = "cafe-loyalty/device-token/v1\n";

/*
 * Device token protocol (AC 18), for the counter app:
 * - A device route answering TOKEN_EXPIRED means: renew, then retry the request.
 * - Renew by signing a fresh issuedAt (now, UTC) for every attempt, including a retry after a lost response; a
 *   renewal is refused unless its issuedAt is later than the last accepted one and within 5 minutes of the server.
 * - The renewal answers a new token, PAIRING_REQUIRED (no renewal for 7 days, or the key is unknown or no longer the
 *   device's newest: pair again, keeping the queue) or DEVICE_REVOKED (wipe PIN hashes and unpair, keeping the queue).
 * - Pairing again sends `previous`, signed with the old key over devicePairProofPayload (the code, the old ids and the
 *   new public key), so the device keeps its id.
 *   From then on only the new key renews; old keys still verify the events they signed.
 */

export const tokenRenewalRequestSchema = z.object({ deviceId: id, keyId: id, issuedAt: timestamp, signature: syncSignatureSchema });
export const tokenRenewalResponseSchema = z.object(deviceToken);
export type TokenRenewalRequest = z.output<typeof tokenRenewalRequestSchema>;

/** The bytes a device signs to renew its access token, domain-separated from event signatures. */
export const deviceTokenSigningPayload = (request: Pick<TokenRenewalRequest, "deviceId" | "keyId" | "issuedAt">): string =>
  `${DEVICE_TOKEN_SIGNING_PREFIX}${request.deviceId.toLowerCase()}\n${request.keyId.toLowerCase()}\n${request.issuedAt}`;

/** Local minutes of the day: a campaign starts at 0-1439 and ends after it, at 1440 (midnight) at the latest. */
const minuteOfDay = z.int().min(0).max(1440);

/** Most campaigns a café may run at once. */
export const MAX_RUNNING_CAMPAIGNS = 20;

/**
 * A new quiet-hour campaign (AC 35): weekdays (ISO, 1 = Monday) and local times of day in the café's time zone, the
 * discount and the order types it applies to. Refused if an order type's discounted price falls below its margin floor.
 */
export const campaignCreateSchema = z
  .object({
    nameAr: optionalArabic(60),
    nameEn: text(60),
    weekdays: z
      .array(z.int().min(1).max(7))
      .min(1, apiText("Pick at least one day."))
      .max(7)
      .refine((days) => new Set(days).size === days.length, apiText("Pick each day once.")),
    startsMinute: minuteOfDay.max(1439),
    endsMinute: minuteOfDay.min(1),
    discount: discountSchema,
    orderTypeIds: z
      .array(id)
      .min(1, apiText("Pick at least one order type."))
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length, apiText("Pick each order type once.")),
  })
  .refine((campaign) => campaign.startsMinute < campaign.endsMinute, { path: ["endsMinute"], message: apiText("End after the start, on the same day.") });

/** A campaign as the counter applies it (AC 35). */
export const campaignTermsSchema = z.object({
  id: z.uuid(),
  nameAr: z.string(),
  nameEn: z.string(),
  weekdays: z.array(z.int().min(1).max(7)),
  startsMinute: minuteOfDay,
  endsMinute: minuteOfDay,
  discount: discountSchema,
  minMarginPercent: z.int().min(0),
  orderTypeIds: z.array(z.uuid()),
});

/** A campaign as the dashboard lists it. */
export const campaignSchema = campaignTermsSchema.extend({ createdAt: timestamp, endedAt: timestamp.nullable() });

/** The café's running campaigns and the most recently ended ones. */
export const campaignsSchema = z.object({ running: z.array(campaignSchema), ended: z.array(campaignSchema) });

/** A win-back offer's terms as the counter applies them: the discount and the café's minimum margin when it was given. */
export const winBackTermsSchema = z.object({ discount: discountSchema, minMarginPercent: z.int().min(0) });

/** A card's open win-back offer as the counter applies it (AC 36): the card it is for, by id, and its own terms. */
export const winBackOfferSchema = winBackTermsSchema.extend({ cardId: z.uuid() });

/**
 * What a counter needs to record visits offline: the order types on sale, priced at a catalog version (AC 32), and the
 * campaigns running now with the time zone they run in (AC 35), and the open win-back offers (AC 36). They default for
 * a server from before Steps 12 and 13 (a rollback): no campaigns, no win-back offers.
 */
export const deviceCatalogSchema = z.object({
  catalogVersion: z.int().min(1),
  timeZone: z.string().default("UTC"),
  campaigns: z.array(campaignTermsSchema).default([]),
  /**
   * The open win-back offers (AC 36): a scanned card with one may be given it, with its own terms, which its passes
   * show. A card typed in by phone number cannot be matched offline, so it gets none.
   */
  winBackOffers: z.array(winBackOfferSchema).default([]),
  orderTypes: z.array(z.object({ id: z.uuid(), nameAr: z.string(), nameEn: z.string(), priceCents: centsSchema, costCents: centsSchema, stampsEarned: z.int() })),
  program: storedProgramSchema.nullable(),
});

/**
 * A reward redemption, online only (AC 31). `eventId` is made by the counter for each redemption and sent again on a
 * retry, which then gets the first answer instead of redeeming twice.
 */
export const redemptionRequestSchema = z.object({ eventId: id, staffId: id, cardQr: z.string().min(1).max(512) });
export const redemptionSchema = z.object({ stampsUsed: z.int().min(1), stampsLeft: z.int().min(0), rewardNameAr: z.string(), rewardNameEn: z.string() });

/**
 * A scanned card's stamps now, online only: the counter asks after a visit scan, to offer the reward when it is ready
 * (in a POST body, so the card's QR stays out of addresses and logs). The visit being recorded is not counted yet.
 */
export const cardStatusRequestSchema = z.object({ cardQr: z.string().min(1).max(512) });
/**
 * The answer, with the holder's name for the counter to greet them: null on a card made before names were asked, and
 * missing from a server from before then (an older counter ignores the field).
 */
export const cardStatusSchema = z.object({ stamps: z.int().min(0), rewardReady: z.boolean(), holderName: z.string().nullable().optional() });

export const deviceInfoSchema = z.object({ deviceId: z.uuid(), deviceName: z.string(), cafe: z.object({ id: z.uuid(), name: z.string() }) });

/** Active staff with what a device needs to check their PINs offline (AC 19). Salts and hashes are base64url. */
export const deviceStaffSchema = z.object({
  staff: z.array(z.object({ id: z.uuid(), name: z.string(), pinSalt: z.string(), pinHash: z.string(), pinIterations: z.int() })),
});

/** A pass counts as failing once this many updates in a row have failed (AC 13): the first retries are routine. */
export const REPEATED_DELIVERY_FAILURES = 3;

/** The wallets whose pass updates keep failing, for the owner dashboard (AC 13); empty when all are going through. */
export const walletDeliveriesSchema = z.object({
  failing: z.array(
    z.object({
      wallet: z.enum(["apple", "google"]),
      /** Passes whose last REPEATED_DELIVERY_FAILURES or more updates failed. */
      passes: z.int().min(1),
      lastFailedAt: timestamp,
      /** A short code of the last failure (such as google_503_UNAVAILABLE), for support. */
      lastError: z.string(),
    }),
  ),
});

/**
 * The busy and quiet hours cover this many whole weeks up to now, so every weekday and hour is counted equally often,
 * except the local hour a daylight-saving change skips (none) or repeats (two real hours).
 */
export const VISIT_HOURS_WEEKS = 4;

/**
 * Customer visits by the weekday and hour they happened in, in the café's time zone (AC 33, 34): visits recorded with
 * a loyalty card, held or discarded ones excepted. Visits without a card are never recorded, so they are not here.
 */
export const visitHoursSchema = z.object({
  timeZone: z.string(),
  from: timestamp,
  to: timestamp,
  /** visits[weekday][hour]: ISO weekdays, index 0 = Monday, and local hours 0-23. */
  visits: z.array(z.array(z.int().min(0)).length(24)).length(7),
});

export type CafeSetup = z.output<typeof cafeSetupSchema>;
export type VisitHours = z.output<typeof visitHoursSchema>;
export type WalletDeliveries = z.output<typeof walletDeliveriesSchema>;
export type OrderType = z.output<typeof orderTypeSchema>;
export type LoyaltyProgram = z.output<typeof loyaltyProgramSchema>;
export type StaffMember = z.output<typeof staffMemberSchema>;
export type Device = z.output<typeof deviceSchema>;
export type Devices = z.output<typeof devicesSchema>;
export type PairingCode = z.output<typeof pairingCodeSchema>;
export type DevicePublicKeyJwk = z.output<typeof devicePublicKeySchema>;
export type PairRequest = z.input<typeof pairRequestSchema>;
export type DeviceCatalog = z.output<typeof deviceCatalogSchema>;
export type CampaignCreate = z.input<typeof campaignCreateSchema>;
export type Campaign = z.output<typeof campaignSchema>;
export type Campaigns = z.output<typeof campaignsSchema>;
export type Redemption = z.output<typeof redemptionSchema>;
export type WinBackSettings = z.output<typeof winBackSettingsSchema>;
export type WinBackTerms = z.output<typeof winBackTermsSchema>;
export type WinBackOffer = z.output<typeof winBackOfferSchema>;
