import { stampsText } from "@cafe-loyalty/db";
import { DEFAULT_COUNTRY_CODE, MAX_HOLDER_NAME, PICTURE_STAMP_SHAPE, isSilhouetteShape, stampGrid, type CardColors, type StampShape } from "@cafe-loyalty/shared";
import { PRIVACY_NOTICE_VERSION, SafeHtml, cardStyle, count, html, page, t, type Lang } from "./customer-html.js";
import { emptyPictureSlotSvg, stampSlotSvg } from "./stamp-picture.js";

/**
 * The customer pages' markup (AC 4, 7, 8, 9), from plain data: the routes in customer-pages.ts load what a page needs
 * and render it here, and the screenshot spec (e2e/dashboard/customer-screens.spec.ts) renders the same views with
 * fake data. No scripts; the one stylesheet comes from page().
 */

/** A form field's error, tied to its field by id. */
const errorBlock = (message: string | undefined, id: string): SafeHtml | false =>
  message !== undefined && html`<p class="field-error" id="${id}" role="alert">${message}</p>`;

/** An aria-describedby attribute naming the ids given, or nothing when none is. */
const describedBy = (ids: readonly (string | null)[]): SafeHtml | "" => {
  const named = ids.filter((id) => id !== null).join(" ");
  return named === "" ? "" : html` aria-describedby="${named}"`;
};

/** The café's program as the customer reads it, in the page's language. */
export interface ProgramView {
  stampsRequired: number;
  reward: string;
}

export interface JoinView {
  path: string;
  cafeName: string;
  /** Who runs the service, named in the privacy notice as keeping the data. */
  operatorName: string;
  program: ProgramView | undefined;
  /** The form's one-time value, which makes sending it twice land on one card. */
  formToken: string;
  values: Readonly<Record<string, string | undefined>>;
  errors: { name?: string; countryCode?: string; phone?: string; email?: string; privacy?: string };
  otherLangHref: string;
}

/** A signup field's aria-describedby: its hint, then its error when it has one. */
const hintAndError = (id: string, error: string | undefined) => describedBy([`${id}-hint`, error === undefined ? null : `${id}-error`]);

/** The café's signup page, opened from its counter QR (AC 4, 5). */
export function joinView(lang: Lang, view: JoinView): string {
  const { cafeName, program, values, errors } = view;
  return page(
    lang,
    t(lang, "joinTitle", { cafe: cafeName }),
    html`<header class="hero">
<p class="kicker">${t(lang, "siteTitle")}</p>
<h1>${t(lang, "joinTitle", { cafe: cafeName })}</h1>
${program === undefined ? null : html`<p>${t(lang, "programSummary", { stamps: count(lang, "stampsToCollect", program.stampsRequired), reward: program.reward })}</p>`}
</header>
<form method="post" action="${view.path}" novalidate class="card join-form">
<input type="hidden" name="lang" value="${lang}">
<input type="hidden" name="form" value="${view.formToken}">
<input type="hidden" name="notice" value="${String(PRIVACY_NOTICE_VERSION)}">
<label for="name">${t(lang, "nameLabel")}</label>
<input id="name" name="name" type="text" autocomplete="name" required maxlength="${String(MAX_HOLDER_NAME)}" value="${values.name ?? ""}"${hintAndError("name", errors.name)}${errors.name === undefined ? "" : html` aria-invalid="true"`}>
<p id="name-hint" class="hint">${t(lang, "nameHint")}</p>
${errorBlock(errors.name, "name-error")}
<div class="phone-fields">
<div class="phone-code">
<label for="country-code">${t(lang, "countryCodeLabel")}</label>
<input id="country-code" name="countryCode" type="text" inputmode="tel" autocomplete="tel-country-code" dir="ltr" required value="${values.countryCode ?? DEFAULT_COUNTRY_CODE}"${hintAndError("country-code", errors.countryCode)}${errors.countryCode === undefined ? "" : html` aria-invalid="true"`}>
</div>
<div class="phone-number">
<label for="phone">${t(lang, "phoneLabel")}</label>
<input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel-national" dir="ltr" required value="${values.phone ?? ""}"${hintAndError("phone", errors.phone)}${errors.phone === undefined ? "" : html` aria-invalid="true"`}>
</div>
</div>
<p id="country-code-hint" class="hint">${t(lang, "countryCodeHint")}</p>
${errorBlock(errors.countryCode, "country-code-error")}
<p id="phone-hint" class="hint">${t(lang, "phoneHint")}</p>
${errorBlock(errors.phone, "phone-error")}
<label for="email">${t(lang, "joinEmailLabel")}</label>
<input id="email" name="email" type="email" autocomplete="email" dir="ltr" value="${values.email ?? ""}" aria-describedby="email-hint${errors.email === undefined ? "" : " email-error"}"${errors.email === undefined ? "" : html` aria-invalid="true"`}>
<p id="email-hint" class="hint">${t(lang, "joinEmailHint")}</p>
${errorBlock(errors.email, "email-error")}
<div class="privacy" id="privacy-text"><strong>${t(lang, "privacyTitle")}</strong><p>${t(lang, "privacyText", { cafe: cafeName, operator: view.operatorName })}</p></div>
<label class="check"><input type="checkbox" name="privacy" value="yes" required aria-describedby="privacy-text${errors.privacy === undefined ? "" : " privacy-error"}"${errors.privacy === undefined ? "" : html` aria-invalid="true"`}${values.privacy === "yes" ? html` checked` : ""}> ${t(lang, "privacyAccept")}</label>
${errorBlock(errors.privacy, "privacy-error")}
<label class="check"><input type="checkbox" name="offers" value="yes"${values.offers === "yes" ? html` checked` : ""}> ${t(lang, "offersLabel", { cafe: cafeName })}</label>
<button type="submit">${t(lang, "joinButton")}</button>
</form>
<p class="aside">${t(lang, "alreadyHaveCard")}</p>
<p class="aside"><a href="/recover?lang=${lang}">${t(lang, "lostCard")}</a></p>`,
    view.otherLangHref,
  );
}

/** How the web card offers a wallet pass: Apple's to Apple devices, Google's to the others, or neither. */
export type WalletLink = { kind: "apple"; href: string } | { kind: "google"; href: string; badge: string } | null;

export interface CardView {
  path: string;
  cafeName: string;
  /** The café's card colours (the face's own stylesheet, cardStyle) and its logo's address, or null for none. */
  colors: CardColors;
  logoPath: string | null;
  /** The shape the café's stamps are drawn in. */
  stampShape: StampShape;
  /** For "From logo", the address of the logo's silhouette (stampMaskPath) the stamps are masked with; else null. */
  stampMaskPath: string | null;
  /** The holder's name, given at signup; null on cards made before it was asked. */
  holderName: string | null;
  stamps: number;
  program: ProgramView | undefined;
  /** The card's signed QR, as an image data URL. */
  qr: string;
  /** The offer the card holds now (offerText), if any. */
  offer: { headline: string; details: string } | undefined;
  /** The feedback page of the card's latest visit (AC 37), while it still takes a message (open, unanswered). */
  feedbackHref: string | undefined;
  /** Whether the card has a recovery email; without one, the card asks for one (AC 8). */
  hasEmail: boolean;
  wallet: WalletLink;
  otherLangHref: string;
}

/**
 * The stamps as the program's slots in the café's shape, full up to the card's count; drawn inline, so they need no
 * image the policy would have to allow. Screen readers get the count in words instead ("4 of 9 stamps"). Rows as the
 * passes have them (`columns-<n>`, customer.css: at most 5 a row, spread evenly).
 */
function stampGridHtml(lang: Lang, shape: StampShape, logoMask: boolean, stamps: number, required: number): SafeHtml {
  // "From logo" and "From picture": the silhouette, through the face's --stamp-logo mask (cardStyle, customer.css),
  // except an empty "From picture" stamp, its ring alone (see-through inside); without one, circles.
  const drawn = isSilhouetteShape(shape) ? "circle" : shape;
  const stamp = (full: boolean) =>
    isSilhouetteShape(shape) && logoMask
      ? new SafeHtml(full || shape !== PICTURE_STAMP_SHAPE ? '<span class="stamp-logo"></span>' : emptyPictureSlotSvg())
      : new SafeHtml(stampSlotSvg(drawn, full));
  const slots = Array.from({ length: required }, (_, index) =>
    index < stamps ? html`<li class="stamp is-filled">${stamp(true)}</li>` : html`<li class="stamp">${stamp(false)}</li>`,
  );
  return html`<p class="visually-hidden">${stampsText(lang, stamps, required)}</p>
<ol class="stamp-grid columns-${String(stampGrid(required).columns)}" aria-hidden="true">${slots}</ol>`;
}

/** A chevron pointing the way reading goes (forward) or back; drawn, and turned round in right-to-left pages. */
const chevron = (direction: "forward" | "back"): SafeHtml =>
  html`<svg class="chevron" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" focusable="false"><path d="${direction === "forward" ? "M8 5l5 5-5 5" : "M12 5l-5 5 5 5"}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/**
 * The web card (AC 7, 10): first the wallet button and its hint, when one is offered (`wallet`), so a customer who has just
 * signed up sees it without scrolling past the QR; then the card itself with its stamps and QR, the latest visit's
 * feedback link, then a way to the card's settings.
 */
export function cardView(lang: Lang, view: CardView): string {
  const { program, stamps } = view;
  const left = program === undefined ? 0 : program.stampsRequired - stamps;
  const ready = program !== undefined && left <= 0;
  return page(
    lang,
    t(lang, "cardTitle", { cafe: view.cafeName }),
    html`${view.wallet === null
  ? null
  : view.wallet.kind === "apple"
    ? html`<p class="wallet-row"><a class="wallet" href="${view.wallet.href}">${t(lang, "addToAppleWallet")}</a></p>`
    : html`<p class="wallet-row"><a class="google-wallet" href="${view.wallet.href}"><img src="${view.wallet.badge}" alt="${t(lang, "addToGoogleWallet")}" width="199" height="55"></a></p>`}
${view.wallet === null ? null : html`<p class="aside">${t(lang, "walletHint")}</p>`}
<article class="loyalty-card" aria-labelledby="card-title">
<div class="card-face">
${view.logoPath === null ? null : html`<img class="card-logo" src="${view.logoPath}" alt="" width="56" height="56">`}
<p class="kicker">${t(lang, "siteTitle")}</p>
<h1 id="card-title">${t(lang, "cardTitle", { cafe: view.cafeName })}</h1>
${view.holderName === null ? null : html`<p class="holder" dir="auto">${view.holderName}</p>`}
${program === undefined ? null : stampGridHtml(lang, view.stampShape, view.stampMaskPath !== null, stamps, program.stampsRequired)}
${program === undefined
  ? null
  : ready
    ? html`<p class="reward is-ready">${t(lang, "rewardReady", { reward: program.reward })}</p>`
    : html`<p class="reward">${t(lang, "stampsToGo", { stamps: count(lang, "stamps", left), reward: program.reward })}</p>`}
</div>
<div class="card-qr">
${ready ? html`<h2 class="ready-heading">${t(lang, "rewardReadyHeading")}</h2>` : null}
<img class="qr" src="${view.qr}" alt="${t(lang, "qrAlt")}" width="288" height="288">
</div>
</article>
${view.offer === undefined
  ? null
  : html`<section class="offer" aria-labelledby="offer-title">
<p class="kicker">${t(lang, "yourOffer")}</p>
<h2 id="offer-title">${view.offer.headline}</h2>
<p>${view.offer.details}</p>
</section>`}
<p class="aside">${t(lang, "keepLink")}</p>
${view.hasEmail
  ? null
  : html`<section aria-labelledby="email-nudge-title" class="card">
<h2 id="email-nudge-title">${t(lang, "emailNudgeTitle")}</h2>
<p>${t(lang, "emailNudgeText")}</p>
<p class="link-row"><a class="link-button next" href="${view.path}/settings?lang=${lang}#email-title"><span>${t(lang, "emailNudgeLink")}</span>${chevron("forward")}</a></p>
</section>`}
${view.feedbackHref === undefined
  ? null
  : html`<section aria-labelledby="feedback-title" class="card">
<h2 id="feedback-title">${t(lang, "cardFeedbackTitle")}</h2>
<p class="link-row"><a class="link-button" href="${view.feedbackHref}">${t(lang, "cardFeedbackLink")}</a></p>
</section>`}
<p class="link-row"><a class="link-button next" href="${view.path}/settings?lang=${lang}"><span>${t(lang, "settingsLink")}</span>${chevron("forward")}</a></p>`,
    view.otherLangHref,
    cardStyle(view.colors, view.stampMaskPath),
  );
}

export interface CardSettingsView {
  /** The card's own path (/c/<secret>): the back link, and the forms post below it. */
  path: string;
  cafeName: string;
  /** The stored recovery email, masked (never shown in full, nor as the field's value), or null for none. */
  maskedEmail: string | null;
  offersOptedIn: boolean;
  /** The section whose form was just saved, which shows "Saved." under its heading. */
  saved: SettingsSection | undefined;
  /** What was typed into a field the page answers with an error, so it is not lost. */
  values: { email?: string };
  errors: { email?: string; delete?: string };
  otherLangHref: string;
}

/**
 * The settings sections with a form that saves. Each form posts with its section's heading as the URL fragment, so
 * the page that answers it (an error, or "Saved." after the redirect) opens at that section, not the top.
 */
export type SettingsSection = "email" | "offers";

const savedNotice = (lang: Lang, shown: boolean): SafeHtml | null => (shown ? html`<p class="notice" role="status">${t(lang, "saved")}</p>` : null);

/**
 * The card's settings (AC 8, 9): its recovery email, offers, and deletion apart at the end, with a way back to the
 * card. The forms post to the card's own paths, which answer back here.
 */
export function cardSettingsView(lang: Lang, view: CardSettingsView): string {
  const { errors } = view;
  return page(
    lang,
    t(lang, "settingsPageTitle", { cafe: view.cafeName }),
    html`<p class="back-row"><a class="standalone" href="${view.path}?lang=${lang}">${chevron("back")}<span>${t(lang, "backToCard")}</span></a></p>
<header class="page-title">
<p class="kicker">${view.cafeName}</p>
<h1>${t(lang, "settingsTitle")}</h1>
</header>
<section aria-labelledby="email-title" class="card">
<h2 id="email-title">${t(lang, "emailTitle")}</h2>
${savedNotice(lang, view.saved === "email")}
<p>${t(lang, "emailText")}</p>
${view.maskedEmail === null ? null : html`<p id="email-current">${t(lang, "emailCurrent", { email: view.maskedEmail })}</p>`}
<form method="post" action="${view.path}/email#email-title" novalidate>
<input type="hidden" name="lang" value="${lang}">
<label for="email">${t(lang, "emailLabel")}</label>
<input id="email" name="email" type="email" autocomplete="email" dir="ltr"${view.values.email === undefined ? "" : html` value="${view.values.email}"`}${describedBy([view.maskedEmail === null ? null : "email-current email-hint", errors.email === undefined ? null : "email-error"])}${errors.email === undefined ? "" : html` aria-invalid="true"`}>
${view.maskedEmail === null ? null : html`<p id="email-hint" class="hint">${t(lang, "emailRemoveHint")}</p>`}
${errorBlock(errors.email, "email-error")}
<button type="submit">${t(lang, "emailSave")}</button>
${view.maskedEmail === null ? null : html`<button type="submit" class="quiet" name="remove" value="yes" formnovalidate>${t(lang, "emailRemove")}</button>`}
</form>
</section>
<section aria-labelledby="offers-title" class="card">
<h2 id="offers-title">${t(lang, "offersTitle")}</h2>
${savedNotice(lang, view.saved === "offers")}
<form method="post" action="${view.path}/offers#offers-title">
<input type="hidden" name="lang" value="${lang}">
<label class="check"><input type="checkbox" name="offers" value="yes"${view.offersOptedIn ? html` checked` : ""}> ${t(lang, "offersLabel", { cafe: view.cafeName })}</label>
<button type="submit">${t(lang, "offersSave")}</button>
</form>
</section>
<section aria-labelledby="delete-title" class="card danger-zone">
<h2 id="delete-title">${t(lang, "deleteTitle")}</h2>
<p id="delete-text">${t(lang, "deleteText")}</p>
<form method="post" action="${view.path}/delete#delete-title" novalidate>
<input type="hidden" name="lang" value="${lang}">
<label class="check"><input type="checkbox" name="confirm" value="yes" required aria-describedby="delete-text${errors.delete === undefined ? "" : " delete-error"}"${errors.delete === undefined ? "" : html` aria-invalid="true"`}> ${t(lang, "deleteConfirm")}</label>
${errorBlock(errors.delete, "delete-error")}
<button type="submit" class="danger">${t(lang, "deleteButton")}</button>
</form>
</section>`,
    view.otherLangHref,
  );
}

/** Card recovery by email: the form, and once sent, the same answer whether or not a card uses it (AC 8). */
export function recoverView(lang: Lang, sent: boolean, error: string | undefined, otherLangHref: string, email = ""): string {
  return page(
    lang,
    t(lang, "recoverTitle"),
    html`<div class="card">
<h1>${t(lang, "recoverTitle")}</h1>
${sent ? html`<p class="notice" role="status">${t(lang, "recoverSent")}</p>` : null}
<p>${t(lang, "recoverText")}</p>
<form method="post" action="/recover" novalidate>
<input type="hidden" name="lang" value="${lang}">
<label for="email">${t(lang, "emailLabel")}</label>
<input id="email" name="email" type="email" autocomplete="email" dir="ltr" required value="${email}"${error === undefined ? "" : html` aria-invalid="true" aria-describedby="email-error"`}>
${errorBlock(error, "email-error")}
<button type="submit">${t(lang, "recoverButton")}</button>
</form>
</div>`,
    otherLangHref,
  );
}

/**
 * The recovery link's page: buttons, so a mail scanner fetching the link cannot use it up (AC 8, 9). Deleting every
 * card cannot be undone, so it takes a ticked box as well; `deleteError` answers a delete sent without it.
 */
export function restoreView(lang: Lang, path: string, otherLangHref: string, deleteError?: string): string {
  return page(
    lang,
    t(lang, "restoreTitle"),
    html`<div class="card">
<h1>${t(lang, "restoreTitle")}</h1>
<p>${t(lang, "restoreText")}</p>
<form method="post" action="${path}"><input type="hidden" name="lang" value="${lang}"><input type="hidden" name="action" value="restore"><button type="submit">${t(lang, "restoreButton")}</button></form>
</div>
<section aria-labelledby="restore-delete-title" class="card danger-zone">
<h2 id="restore-delete-title">${t(lang, "restoreDeleteTitle")}</h2>
<p id="restore-delete-text">${t(lang, "restoreDeleteText")}</p>
<form method="post" action="${path}#restore-delete-title" novalidate>
<input type="hidden" name="lang" value="${lang}">
<input type="hidden" name="action" value="delete">
<label class="check"><input type="checkbox" name="confirm" value="yes" required aria-describedby="restore-delete-text${deleteError === undefined ? "" : " restore-delete-error"}"${deleteError === undefined ? "" : html` aria-invalid="true"`}> ${t(lang, "restoreDeleteConfirm")}</label>
${errorBlock(deleteError, "restore-delete-error")}
<button type="submit" class="danger">${t(lang, "restoreDeleteButton")}</button>
</form>
</section>`,
    otherLangHref,
  );
}

/** The restored cards' new links: the only place they appear, so the page has no language switch. */
export function restoredView(lang: Lang, cards: readonly { href: string; label: string }[]): string {
  return page(
    lang,
    t(lang, "restoredTitle"),
    html`<div class="card">
<h1>${t(lang, "restoredTitle")}</h1>
<p>${t(lang, "restoredText")}</p>
<ul class="card-links">${cards.map((card) => html`<li><a href="${card.href}"><bdi>${card.label}</bdi></a></li>`)}</ul>
</div>`,
    null,
  );
}

/** The undo link sent to a card's old recovery email: asks for that address, so a mail scanner cannot use it. */
export function undoEmailView(lang: Lang, path: string, error: string | undefined, otherLangHref: string, email = ""): string {
  return page(
    lang,
    t(lang, "undoTitle"),
    html`<div class="card">
<h1>${t(lang, "undoTitle")}</h1>
<p>${t(lang, "undoText")}</p>
<form method="post" action="${path}" novalidate>
<input type="hidden" name="lang" value="${lang}">
<label for="email">${t(lang, "emailLabel")}</label>
<input id="email" name="email" type="email" autocomplete="email" dir="ltr" required value="${email}"${error === undefined ? "" : html` aria-invalid="true" aria-describedby="email-error"`}>
${errorBlock(error, "email-error")}
<button type="submit">${t(lang, "undoButton")}</button>
</form>
</div>`,
    otherLangHref,
  );
}

/** After a card (or every card of an email) is deleted (AC 9). */
export function deletedView(lang: Lang, otherLangHref: string): string {
  return page(lang, t(lang, "deletedTitle"), html`<div class="card"><h1>${t(lang, "deletedTitle")}</h1><p role="status">${t(lang, "deletedText")}</p></div>`, otherLangHref);
}

/** The way on from an error page, such as asking for a new link. */
export interface NextStep {
  href: string;
  label: string;
}

/** An error page: the message as its heading, and the way on from it when there is one. */
export function errorView(lang: Lang, message: string, otherLangHref: string, next?: NextStep): string {
  return page(
    lang,
    t(lang, "errorTitle"),
    html`<div class="card"><h1>${message}</h1>${next === undefined ? null : html`<p class="link-row"><a class="link-button" href="${next.href}">${next.label}</a></p>`}</div>`,
    otherLangHref,
  );
}

export interface FeedbackView {
  path: string;
  cafeName: string;
  /** The café's Google review link, or null for none. */
  reviewUrl: string | null;
  /** The form, the thanks after sending, a request already answered, or one too old to answer. */
  state: "form" | "sent" | "done" | "closed";
  message: string;
  error: string | undefined;
  otherLangHref: string;
}

/**
 * A visit's feedback page (AC 37): a private message to the owner and the café's Google review link, both offered to
 * every customer. No rating is asked, so nothing decides who sees the review link (no review gating).
 */
export function feedbackView(lang: Lang, view: FeedbackView): string {
  const { error } = view;
  const review =
    view.reviewUrl === null
      ? null
      : html`<section aria-labelledby="review-title" class="card">
<h2 id="review-title">${t(lang, "reviewTitle", { cafe: view.cafeName })}</h2>
<p>${t(lang, "reviewText")}</p>
<p class="link-row"><a class="link-button" href="${view.reviewUrl}" rel="noreferrer">${t(lang, "reviewButton")}</a></p>
</section>`;
  const body =
    view.state === "form"
      ? html`<form method="post" action="${view.path}" novalidate class="card">
<h1>${t(lang, "feedbackTitle", { cafe: view.cafeName })}</h1>
<p>${t(lang, "feedbackText")}</p>
<input type="hidden" name="lang" value="${lang}">
<label for="message">${t(lang, "feedbackLabel")}</label>
<textarea id="message" name="message" rows="6" maxlength="2000" required aria-describedby="message-hint${error === undefined ? "" : " message-error"}"${error === undefined ? "" : html` aria-invalid="true"`}>${view.message}</textarea>
<p id="message-hint" class="hint">${t(lang, "feedbackHint")}</p>
${errorBlock(error, "message-error")}
<button type="submit">${t(lang, "feedbackSend")}</button>
</form>`
      : html`<div class="card">
<h1>${t(lang, "feedbackTitle", { cafe: view.cafeName })}</h1>
<p class="notice" role="status">${t(lang, view.state === "sent" ? "feedbackSent" : view.state === "closed" ? "feedbackClosed" : "feedbackDone")}</p>
</div>`;
  return page(lang, t(lang, "feedbackTitle", { cafe: view.cafeName }), html`${body}
${review}`, view.otherLangHref);
}
