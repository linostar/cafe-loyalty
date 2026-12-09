import { withCafe, withLookup, type AuditActorType, type Database } from "@cafe-loyalty/db";
import {
  ApiError,
  PRODUCT_NAME,
  loginRequestSchema,
  passwordChangeRequestSchema,
  passwordResetCompleteRequestSchema,
  passwordResetRequestSchema,
  signupRequestSchema,
  type OwnerSession,
  apiText,
} from "@cafe-loyalty/shared";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from "fastify";
import type { Kysely, Transaction } from "kysely";
import { SESSION_ABSOLUTE_TIMEOUT_SECONDS, SESSION_IDLE_TIMEOUT_SECONDS, findSession, ownerOf } from "./access.js";
import type { BackgroundTasks } from "./background.js";
import { refuseCommonPassword } from "./common-passwords.js";
import { clearedSessionCookie, hashPassword, hashToken, newToken, readSessionCookie, sessionCookie, verifyPassword } from "./credentials.js";
import { audit, isUniqueViolation, now, secondsAgo, secondsFromNow } from "./db-helpers.js";
import { parseInput, rateLimited } from "./http-errors.js";
import type { EmailMessage, Mailer } from "./mailer.js";
import { RateLimiter, clientKey } from "./rate-limit.js";

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A password reset link works for this long (AC 16). */
export const RESET_TOKEN_TTL_SECONDS = 30 * MINUTE;

// Promises no new email: past the per-email budget none is sent (the newest one sent still works).
export const RESET_REQUESTED_MESSAGE = apiText(
  "If an account uses this email, a link to reset the password is on its way or already in its inbox. Use the newest one; each link works for 30 minutes after it was sent.",
);

export interface OwnerAuthOptions {
  db: Kysely<Database>;
  mailer: Mailer;
  background: BackgroundTasks;
  /** Public dashboard address; reset links open its /reset-password page. */
  dashboardUrl: string;
}

const inviteExpired = () => new ApiError("LINK_EXPIRED", apiText("This invite link has expired or was already used. Ask for a new invite."));
const resetExpired = () =>
  new ApiError("LINK_EXPIRED", apiText("This password reset link has expired, was already used, or was replaced by a newer one. Use the newest email's link, or request a new one."));
/** The key of an address an account signed in from, bound to the password it used (its time of change). */
export const knownKey = (accountId: string, passwordChangedAt: Date, client: string) => `${accountId} ${passwordChangedAt.toISOString()} ${client}`;
/** An audit entry about the owner's own account. */
const auditOwner = (trx: Transaction<Database>, cafeId: string, ownerId: string, action: string, actorType: AuditActorType = "owner") =>
  audit(trx, { cafeId, actorType, actorId: actorType === "owner" ? ownerId : null, action, entityType: "owner", entityId: ownerId });

/** Creates a session for the owner (dropping their timed-out ones) and returns its token for the cookie. */
async function startSession(trx: Transaction<Database>, cafeId: string, ownerId: string): Promise<string> {
  await trx
    .deleteFrom("owner_sessions")
    .where("owner_id", "=", ownerId)
    .where((eb) => eb.or([eb("expires_at", "<=", now()), eb("last_seen_at", "<=", secondsAgo(SESSION_IDLE_TIMEOUT_SECONDS))]))
    .execute();
  const token = newToken();
  await trx
    .insertInto("owner_sessions")
    .values({ cafe_id: cafeId, owner_id: ownerId, token_hash: hashToken(token), expires_at: secondsFromNow(SESSION_ABSOLUTE_TIMEOUT_SECONDS) })
    .execute();
  return token;
}

async function loadSession(trx: Transaction<Database>, ownerId: string): Promise<OwnerSession> {
  const row = await trx
    .selectFrom("owners")
    .innerJoin("cafes", "cafes.id", "owners.cafe_id")
    .select(["owners.id as ownerId", "owners.email", "cafes.id as cafeId", "cafes.name"])
    .where("owners.id", "=", ownerId)
    .executeTakeFirstOrThrow();
  return { owner: { id: row.ownerId, email: row.email }, cafe: { id: row.cafeId, name: row.name } };
}

/*
 * Owner row locks: every path that changes an owner's password or reset tokens first locks the owner row FOR NO KEY
 * UPDATE, so they run one at a time and always lock in the same order. NO KEY UPDATE, not UPDATE: inserting a row
 * that references the owner (a session, reset token or pairing code) takes KEY SHARE on it, which UPDATE would block,
 * deadlocking against a transaction that holds that row's child locks.
 */

/**
 * Sets a new password and ends everything the old one could reach: every session, every reset link and every
 * open pairing code the owner created (AC 15, 16).
 */
async function setPassword(trx: Transaction<Database>, cafeId: string, ownerId: string, passwordHash: string, action: string): Promise<void> {
  await trx.updateTable("owners").set({ password_hash: passwordHash, password_changed_at: now() }).where("id", "=", ownerId).execute();
  await trx.deleteFrom("owner_sessions").where("owner_id", "=", ownerId).execute();
  await trx.deleteFrom("password_reset_tokens").where("owner_id", "=", ownerId).execute();
  await trx.deleteFrom("pairing_codes").where("owner_id", "=", ownerId).execute();
  await auditOwner(trx, cafeId, ownerId, action);
}

export function passwordResetEmail(to: string, link: string): EmailMessage {
  return {
    to,
    subject: `Reset your ${PRODUCT_NAME} password`,
    text: [
      `Someone asked to reset the password of your ${PRODUCT_NAME} account.`,
      `To choose a new password, open this link within 30 minutes: ${link}`,
      "If you asked more than once, only the link in the newest email works.",
      "If you did not ask for this, ignore this email. Your password stays the same.",
      "",
      `طلب أحدهم إعادة تعيين كلمة مرور حسابك في ${PRODUCT_NAME}.`,
      `لاختيار كلمة مرور جديدة، افتح هذا الرابط خلال 30 دقيقة: ${link}`,
      "إذا طلبت أكثر من مرة، فالرابط في أحدث رسالة هو الوحيد الذي يعمل.",
      "إذا لم تطلب ذلك، تجاهل هذه الرسالة. كلمة مرورك لن تتغير.",
    ].join("\n"),
  };
}

/**
 * Sent to the owner after every password change or reset. Paired counters keep working through one (ending them would
 * stop the café's counter), so the email says where to remove a phone the owner does not know.
 */
export function passwordChangedEmail(to: string): EmailMessage {
  return {
    to,
    subject: `Your ${PRODUCT_NAME} password was changed`,
    text: [
      `The password of your ${PRODUCT_NAME} account was just changed, and every signed-in session was ended.`,
      "If you did this, there is nothing more to do. The phones paired with your counter stay paired.",
      "If you did not, reset your password now (Forgot your password? on the sign-in page). Then open the page of your paired phones in the dashboard and remove every phone you do not know.",
      "",
      `تم تغيير كلمة مرور حسابك في ${PRODUCT_NAME} للتو، وأُنهيت كل الجلسات المفتوحة.`,
      "إذا كنت أنت من غيّرها، فلا شيء آخر عليك فعله. الهواتف المقترنة بالكاونتر تبقى مقترنة.",
      "إذا لم تكن أنت، أعد تعيين كلمة المرور الآن (نسيت كلمة المرور؟ في صفحة تسجيل الدخول). ثم افتح صفحة الهواتف المقترنة في لوحة التحكم وأزل كل هاتف لا تعرفه.",
    ].join("\n"),
  };
}

/** Owner accounts (AC 15, 16): registered by apiRoutes under `/api/auth`. */
export function ownerAuthRoutes(app: FastifyInstance, options: OwnerAuthOptions, done: (error?: Error) => void): void {
  const { db, mailer, background } = options;
  const limits = {
    signupPerIp: new RateLimiter(10, HOUR * 1000),
    // An invite's holder learns from CONFLICT that an email has an account: a few such answers a day per invite, no more.
    // ponytail: in memory like every limit here, so a restart gives an invite its tries back; count them on the invite
    // row if that ever matters.
    signupConflictsPerInvite: new RateLimiter(5, DAY * 1000),
    loginPerIp: new RateLimiter(30, 15 * MINUTE * 1000),
    // Failures only, so a correct password never uses up the budget, and per address so that someone who knows
    // an owner's email cannot lock them out from one place; the looser per-account cap bounds distributed guessing.
    loginFailuresPerAccountAndIp: new RateLimiter(10, 15 * MINUTE * 1000),
    loginFailuresPerAccount: new RateLimiter(100, HOUR * 1000),
    // Addresses an account signed up or signed in from in the last 30 days (a key is "known" while its window lasts;
    // each sign-in restarts it). The per-account cap does not apply to them, so failures sent from elsewhere cannot
    // keep the owner out of the place they usually sign in from; the per-address limits above still do apply. A key
    // names the account, its password's time of change and the address, so a mark earned with a password that was
    // changed since (in any process) is never found again.
    loginKnownAccountAndIp: new RateLimiter(1, 30 * DAY * 1000),
    resetRequestPerIp: new RateLimiter(5, HOUR * 1000),
    // No longer than a link lives: while an email's budget is used up, its newest link (only the newest works) still
    // does, so requests someone else made cannot leave the owner with no working link.
    resetRequestPerAccount: new RateLimiter(3, RESET_TOKEN_TTL_SECONDS * 1000),
    resetCompletePerIp: new RateLimiter(10, 15 * MINUTE * 1000),
    passwordChangePerOwner: new RateLimiter(10, 15 * MINUTE * 1000),
  };

  function enforce(limiter: RateLimiter, key: string, reply: FastifyReply): void {
    const wait = limiter.hit(key);
    if (wait > 0) {
      throw rateLimited(reply, wait);
    }
  }

  /** Tells the owner their password changed, after the response: a failed email never undoes the change. */
  function notifyPasswordChanged(email: string, cafeId: string, ownerId: string, log: FastifyBaseLogger): void {
    background.run("password-changed-email", async () => {
      try {
        await mailer.send(passwordChangedEmail(email));
      } catch (error) {
        log.error({ err: error, cafeId, ownerId }, "password changed email failed");
        return;
      }
      log.info({ cafeId, ownerId }, "password changed email sent");
    });
  }

  async function sendPasswordReset(email: string, log: FastifyBaseLogger): Promise<void> {
    const owner = await withLookup(db, { ownerEmail: email }, (trx) =>
      trx.selectFrom("owners").select(["id", "cafe_id"]).where("email", "=", email).executeTakeFirst(),
    );
    if (owner === undefined) {
      log.info("password reset requested for an email with no account");
      return;
    }
    const token = newToken();
    await withCafe(db, owner.cafe_id, async (trx) => {
      // Only the newest link works: the row lock makes overlapping requests replace each other's link in turn.
      await trx.selectFrom("owners").select("id").where("id", "=", owner.id).forNoKeyUpdate().execute();
      await trx.deleteFrom("password_reset_tokens").where("owner_id", "=", owner.id).execute();
      await trx
        .insertInto("password_reset_tokens")
        .values({ cafe_id: owner.cafe_id, owner_id: owner.id, token_hash: hashToken(token), expires_at: secondsFromNow(RESET_TOKEN_TTL_SECONDS) })
        .execute();
      await auditOwner(trx, owner.cafe_id, owner.id, "owner.password_reset_requested", "system");
    });
    const link = new URL("/reset-password", options.dashboardUrl);
    // In the fragment, which browsers never send to a server or put in a Referer header.
    link.hash = `token=${token}`;
    try {
      await mailer.send(passwordResetEmail(email, link.toString()));
    } catch (error) {
      log.error({ err: error, cafeId: owner.cafe_id, ownerId: owner.id }, "password reset email failed");
      return;
    }
    log.info({ cafeId: owner.cafe_id, ownerId: owner.id }, "password reset email sent");
  }

  /** Claims an operator invite: creates the owner of the invite's café and signs them in. */
  app.post("/signup", { config: { access: "public" } }, async (request, reply) => {
    enforce(limits.signupPerIp, clientKey(request.ip), reply);
    const body = parseInput(signupRequestSchema, request.body);
    refuseCommonPassword(body.password, "password");
    const inviteHash = hashToken(body.inviteToken);
    const invite = await withLookup(db, { secretHash: inviteHash }, (trx) =>
      trx
        .selectFrom("owner_invites")
        .select(["id", "cafe_id"])
        .where("token_hash", "=", inviteHash)
        .where("used_at", "is", null)
        .where("expires_at", ">", now())
        .executeTakeFirst(),
    );
    if (invite === undefined) {
      throw inviteExpired();
    }
    const conflictsWait = limits.signupConflictsPerInvite.check(invite.id);
    if (conflictsWait > 0) {
      throw rateLimited(reply, conflictsWait);
    }
    const passwordHash = await hashPassword(body.password);
    let created: { token: string; session: OwnerSession; passwordChangedAt: Date };
    try {
      created = await withCafe(db, invite.cafe_id, async (trx) => {
        const claimed = await trx
          .updateTable("owner_invites")
          .set({ used_at: now() })
          .where("id", "=", invite.id)
          .where("used_at", "is", null)
          .where("expires_at", ">", now())
          .executeTakeFirst();
        if (claimed.numUpdatedRows === 0n) {
          throw inviteExpired();
        }
        const owner = await trx
          .insertInto("owners")
          .values({ cafe_id: invite.cafe_id, email: body.email, password_hash: passwordHash })
          .returning(["id", "password_changed_at"])
          .executeTakeFirstOrThrow();
        await auditOwner(trx, invite.cafe_id, owner.id, "owner.signed_up");
        const token = await startSession(trx, invite.cafe_id, owner.id);
        return { token, session: await loadSession(trx, owner.id), passwordChangedAt: owner.password_changed_at };
      });
    } catch (error) {
      // The transaction rolled back, so the invite is still unused.
      if (isUniqueViolation(error, "owners_email_key")) {
        // Counted before answering: of requests that passed the check above together, only those within the budget
        // learn that the email has an account.
        const overBudget = limits.signupConflictsPerInvite.hit(invite.id);
        if (overBudget > 0) {
          throw rateLimited(reply, overBudget);
        }
        throw new ApiError("CONFLICT", apiText("This email already has an account. Sign in instead, or use another email."));
      }
      throw error;
    }
    limits.loginKnownAccountAndIp.restart(knownKey(created.session.owner.id, created.passwordChangedAt, clientKey(request.ip)));
    request.log.info({ cafeId: invite.cafe_id, ownerId: created.session.owner.id }, "owner signed up");
    return reply.code(201).header("set-cookie", sessionCookie(created.token, SESSION_ABSOLUTE_TIMEOUT_SECONDS)).send(created.session);
  });

  app.post("/login", { config: { access: "public" } }, async (request, reply) => {
    const client = clientKey(request.ip);
    enforce(limits.loginPerIp, client, reply);
    const body = parseInput(loginRequestSchema, request.body);
    const accountAndClient = `${body.email} ${client}`;
    const owner = await withLookup(db, { ownerEmail: body.email }, (trx) =>
      trx.selectFrom("owners").select(["id", "cafe_id", "password_hash", "password_changed_at"]).where("email", "=", body.email).executeTakeFirst(),
    );
    const known = owner !== undefined && limits.loginKnownAccountAndIp.check(knownKey(owner.id, owner.password_changed_at, client)) > 0;
    const wait = Math.max(limits.loginFailuresPerAccountAndIp.check(accountAndClient), known ? 0 : limits.loginFailuresPerAccount.check(body.email));
    if (wait > 0) {
      // A refused attempt is not counted, so it cannot push the account's overall cap.
      throw rateLimited(reply, wait);
    }
    // Counted now as a failure and refunded if the password is right: counting only after the slow check would let
    // parallel requests all pass the check above.
    limits.loginFailuresPerAccountAndIp.hit(accountAndClient);
    limits.loginFailuresPerAccount.hit(body.email);
    const valid = await verifyPassword(owner?.password_hash, body.password);
    if (owner === undefined || !valid) {
      request.log.info({ cafeId: owner?.cafe_id ?? null }, "owner sign-in failed");
      throw new ApiError("UNAUTHENTICATED", apiText("The email or password is wrong. Try again, or reset your password."));
    }
    limits.loginFailuresPerAccountAndIp.refund(accountAndClient);
    limits.loginFailuresPerAccount.refund(body.email);
    const created = await withCafe(db, owner.cafe_id, async (trx) => {
      // The hash was checked outside this transaction. Locking the owner row and comparing again orders this
      // sign-in against a concurrent password change or reset, so no session made with the old password outlives it.
      const current = await trx.selectFrom("owners").select("password_hash").where("id", "=", owner.id).forShare().executeTakeFirst();
      if (current?.password_hash !== owner.password_hash) {
        throw new ApiError("UNAUTHENTICATED", apiText("The email or password is wrong. Try again, or reset your password."));
      }
      const token = await startSession(trx, owner.cafe_id, owner.id);
      await auditOwner(trx, owner.cafe_id, owner.id, "owner.signed_in");
      return { token, session: await loadSession(trx, owner.id) };
    });
    // Only now, after the locked comparison: a sign-in that lost to a password change or reset earns no mark.
    limits.loginKnownAccountAndIp.restart(knownKey(owner.id, owner.password_changed_at, client));
    request.log.info({ cafeId: owner.cafe_id, ownerId: owner.id }, "owner signed in");
    return reply.header("set-cookie", sessionCookie(created.token, SESSION_ABSOLUTE_TIMEOUT_SECONDS)).send(created.session);
  });

  app.get("/session", { config: { access: "owner" } }, async (request) => {
    const owner = ownerOf(request);
    return withCafe(db, owner.cafeId, (trx) => loadSession(trx, owner.ownerId));
  });

  /** Ends every session of the owner, not only this one (AC 15). Always clears the cookie. */
  app.post("/logout", { config: { access: "public" } }, async (request, reply) => {
    const token = readSessionCookie(request.headers.cookie);
    const session = token === undefined ? undefined : await findSession(db, token);
    if (session !== undefined) {
      await withCafe(db, session.cafeId, async (trx) => {
        await trx.deleteFrom("owner_sessions").where("owner_id", "=", session.ownerId).execute();
        await auditOwner(trx, session.cafeId, session.ownerId, "owner.signed_out");
      });
      request.log.info({ cafeId: session.cafeId, ownerId: session.ownerId }, "owner signed out");
    }
    return reply.code(204).header("set-cookie", clearedSessionCookie).send();
  });

  /** Changes the password and ends every session, this one included (AC 15). */
  app.post("/password", { config: { access: "owner" } }, async (request, reply) => {
    const owner = ownerOf(request);
    enforce(limits.passwordChangePerOwner, owner.ownerId, reply);
    const body = parseInput(passwordChangeRequestSchema, request.body);
    refuseCommonPassword(body.newPassword, "newPassword");
    const current = await withCafe(db, owner.cafeId, (trx) =>
      trx.selectFrom("owners").select(["password_hash", "email"]).where("id", "=", owner.ownerId).executeTakeFirstOrThrow(),
    );
    if (!(await verifyPassword(current.password_hash, body.currentPassword))) {
      throw new ApiError("VALIDATION_FAILED", apiText("The current password is wrong. Check it and try again."), [{ path: "currentPassword", issue: apiText("The current password is wrong. Check it and try again.") }]);
    }
    const passwordHash = await hashPassword(body.newPassword);
    await withCafe(db, owner.cafeId, async (trx) => {
      // Compare-and-set: the current password was checked outside this transaction, so a reset that finished in
      // between must not be overwritten by someone holding the old password.
      const locked = await trx.selectFrom("owners").select("password_hash").where("id", "=", owner.ownerId).forNoKeyUpdate().executeTakeFirstOrThrow();
      if (locked.password_hash !== current.password_hash) {
        throw new ApiError("CONFLICT", apiText("Your password was changed somewhere else just now. Sign in again with the new password."));
      }
      await setPassword(trx, owner.cafeId, owner.ownerId, passwordHash, "owner.password_changed");
    });
    request.log.info({ cafeId: owner.cafeId, ownerId: owner.ownerId }, "owner password changed");
    notifyPasswordChanged(current.email, owner.cafeId, owner.ownerId, request.log);
    return reply.code(204).header("set-cookie", clearedSessionCookie).send();
  });

  /**
   * Starts a password reset. The reply is the same whether or not the email has an account, and it is sent
   * before any lookup, so its timing cannot tell either (AC 16); the lookup and the email run afterwards. Past the
   * per-email budget it still answers 202 and sends nothing: a 429 would let anyone who knows the owner's email use up
   * their reset requests, keeping them locked out of an account they could otherwise recover.
   */
  app.post("/password-reset", { config: { access: "public" } }, async (request, reply) => {
    enforce(limits.resetRequestPerIp, clientKey(request.ip), reply);
    const body = parseInput(passwordResetRequestSchema, request.body);
    const log = request.log;
    const wait = limits.resetRequestPerAccount.hit(body.email);
    if (wait > 0) {
      // No address or account in the log: matched to a report by its time, and by when this email may send again.
      log.info({ retryAfterSeconds: wait }, "password reset email skipped: this email's budget is used until its newest link expires");
    } else {
      background.run("password-reset-email", () => sendPasswordReset(body.email, log));
    }
    return reply.code(202).send({ message: RESET_REQUESTED_MESSAGE });
  });

  /** Sets a new password from a reset link: single-use, and it ends every session (AC 16). */
  app.post("/password-reset/complete", { config: { access: "public" } }, async (request, reply) => {
    enforce(limits.resetCompletePerIp, clientKey(request.ip), reply);
    const body = parseInput(passwordResetCompleteRequestSchema, request.body);
    refuseCommonPassword(body.password, "password");
    const tokenHash = hashToken(body.token);
    const reset = await withLookup(db, { secretHash: tokenHash }, (trx) =>
      trx
        .selectFrom("password_reset_tokens")
        .select(["id", "cafe_id", "owner_id"])
        .where("token_hash", "=", tokenHash)
        .where("expires_at", ">", now())
        .executeTakeFirst(),
    );
    if (reset === undefined) {
      throw resetExpired();
    }
    const passwordHash = await hashPassword(body.password);
    const email = await withCafe(db, reset.cafe_id, async (trx) => {
      // The owner row is locked first, in the same order as every other path that touches owners and their reset
      // tokens, so two of them can never deadlock.
      const owner = await trx.selectFrom("owners").select("email").where("id", "=", reset.owner_id).forNoKeyUpdate().executeTakeFirstOrThrow();
      const used = await trx.deleteFrom("password_reset_tokens").where("id", "=", reset.id).where("expires_at", ">", now()).executeTakeFirst();
      if (used.numDeletedRows === 0n) {
        throw resetExpired();
      }
      await setPassword(trx, reset.cafe_id, reset.owner_id, passwordHash, "owner.password_reset");
      return owner.email;
    });
    // Whoever reset the password controls the email, so failed sign-ins counted against the account no longer apply.
    limits.loginFailuresPerAccount.clearWhere((key) => key === email);
    limits.loginFailuresPerAccountAndIp.clearWhere((key) => key.startsWith(`${email} `));
    request.log.info({ cafeId: reset.cafe_id, ownerId: reset.owner_id }, "owner password reset");
    notifyPasswordChanged(email, reset.cafe_id, reset.owner_id, request.log);
    return reply.code(204).send();
  });

  done();
}
