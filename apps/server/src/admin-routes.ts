import { withCafe, withLookup, withOperator, type Database, type OperatorEventAction } from "@cafe-loyalty/db";
import {
  ADMIN_PAYMENTS_SHOWN,
  ApiError,
  adminCafeUpdateSchema,
  cafeCreateSchema,
  loginRequestSchema,
  logoUploadSchema,
  pictureUploadSchema,
  operatorPasswordChangeRequestSchema,
  paymentRecordSchema,
  paymentVoidSchema,
  type AdminCafe,
  type AdminInvite,
  type OperatorSession,
  apiText,
} from "@cafe-loyalty/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { sql, type Kysely, type Transaction } from "kysely";
import { z } from "zod";
import type { BackgroundTasks } from "./background.js";
import { OPERATOR_SESSION_ABSOLUTE_TIMEOUT_SECONDS, OPERATOR_SESSION_IDLE_TIMEOUT_SECONDS, findOperatorSession, operatorOf } from "./access.js";
import { refuseCommonPassword } from "./common-passwords.js";
import { clearedOperatorCookie, hashPassword, hashToken, newToken, operatorSessionCookie, readOperatorCookie, verifyPassword } from "./credentials.js";
import { audit, now, secondsAgo, secondsFromNow } from "./db-helpers.js";
import { parseInput, rateLimited } from "./http-errors.js";
import { insertInvite, inviteLink } from "./invites.js";
import { knownKey } from "./owner-auth.js";
import { LOGO_BODY_LIMIT_BYTES, LOGO_UPLOADS_PER_HOUR, processLogo, processStampPicture } from "./logo-image.js";
import { refuseLogoStampWithoutLogo, setLogo, setPicture, unsetLogo, unsetPicture } from "./logo-routes.js";
import { RateLimiter, clientKey } from "./rate-limit.js";

export interface AdminRoutesOptions {
  db: Kysely<Database>;
  background: BackgroundTasks;
  /** Public dashboard address, for owner signup links. */
  dashboardUrl: string;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const idParams = z.object({ id: z.uuid("Use a café from the list.") });
const wrongCredentials = () => new ApiError("UNAUTHENTICATED", apiText("The email or password is wrong. Try again, or ask for a new password from create-operator."));
const cafeNotFound = () => new ApiError("NOT_FOUND", apiText("This café no longer exists. Reload the list."));
const paymentNotFound = () => new ApiError("NOT_FOUND", apiText("This payment is not in this café's list. Reload the page."));
const paymentParams = z.object({ id: z.uuid("Use a café from the list."), paymentId: z.uuid(apiText("This payment is not in this café's list. Reload the page.")) });

/**
 * Appends an operator account event (migration 0043), inside withOperator for that operator. `client` is the caller's
 * rate-limit key (clientKey), so the trail says from where.
 */
const recordEvent = (trx: Transaction<Database>, operatorId: string, action: OperatorEventAction, client: string) =>
  trx.insertInto("operator_events").values({ operator_id: operatorId, action, client }).execute();

/** Creates a session for the operator (dropping their timed-out ones) and returns its token for the cookie. */
async function startSession(trx: Transaction<Database>, operatorId: string): Promise<string> {
  await trx
    .deleteFrom("operator_sessions")
    .where("operator_id", "=", operatorId)
    .where((eb) => eb.or([eb("expires_at", "<=", now()), eb("last_seen_at", "<=", secondsAgo(OPERATOR_SESSION_IDLE_TIMEOUT_SECONDS))]))
    .execute();
  const token = newToken();
  await trx
    .insertInto("operator_sessions")
    .values({ operator_id: operatorId, token_hash: hashToken(token), expires_at: secondsFromNow(OPERATOR_SESSION_ABSOLUTE_TIMEOUT_SECONDS) })
    .execute();
  return token;
}

async function loadSession(trx: Transaction<Database>, operatorId: string): Promise<OperatorSession> {
  const row = await trx.selectFrom("operators").select(["id", "email"]).where("id", "=", operatorId).executeTakeFirstOrThrow();
  return { operator: { id: row.id, email: row.email } };
}

/** A café as the admin screen shows it, read inside its withCafe; undefined when it does not exist. */
async function loadCafe(trx: Transaction<Database>, cafeId: string): Promise<AdminCafe | undefined> {
  const cafe = await trx
    .selectFrom("cafes")
    .select(["id", "name", "plan", "created_at", "card_background", "card_foreground", "card_label", "stamp_shape"])
    .where("id", "=", cafeId)
    .executeTakeFirst();
  if (cafe === undefined) {
    return undefined;
  }
  const logo = await trx.selectFrom("cafe_logos").select(["hash", "stamp_mask_hash"]).where("cafe_id", "=", cafeId).executeTakeFirst();
  const picture = await trx.selectFrom("cafe_pictures").select("stamp_mask_hash").where("cafe_id", "=", cafeId).executeTakeFirst();
  const payments = await trx
    .selectFrom("cafe_payments")
    .leftJoin("cafe_payment_voids", "cafe_payment_voids.payment_id", "cafe_payments.id")
    .select([
      "cafe_payments.id",
      "cafe_payments.amount_cents",
      sql<string>`to_char(cafe_payments.paid_on, 'YYYY-MM-DD')`.as("paid_on"),
      "cafe_payments.method",
      "cafe_payments.reference",
      "cafe_payments.created_at",
      "cafe_payment_voids.created_at as voided_at",
      "cafe_payment_voids.reason as void_reason",
    ])
    .orderBy("cafe_payments.paid_on", "desc")
    .orderBy("cafe_payments.created_at", "desc")
    .limit(ADMIN_PAYMENTS_SHOWN)
    .execute();
  // A voided payment stays listed but no longer counts toward what the café paid.
  const paid = await trx
    .selectFrom("cafe_payments")
    .leftJoin("cafe_payment_voids", "cafe_payment_voids.payment_id", "cafe_payments.id")
    .where("cafe_payment_voids.payment_id", "is", null)
    .select(sql<string>`coalesce(sum(cafe_payments.amount_cents), 0)`.as("total"))
    .executeTakeFirstOrThrow();
  const owners = await trx.selectFrom("owners").select(["email", "created_at"]).orderBy("created_at").orderBy("id").execute();
  const openInvites = await trx
    .selectFrom("owner_invites")
    .select(["id", "created_at", "expires_at"])
    .where("used_at", "is", null)
    .where("expires_at", ">", now())
    .orderBy("expires_at")
    .orderBy("id")
    .execute();
  return {
    id: cafe.id,
    name: cafe.name,
    plan: cafe.plan,
    createdAt: cafe.created_at.toISOString(),
    cardColors: { background: cafe.card_background, foreground: cafe.card_foreground, label: cafe.card_label },
    logoHash: logo?.hash?.toString("hex") ?? null,
    stampMaskHash: logo?.stamp_mask_hash?.toString("hex") ?? null,
    pictureMaskHash: picture?.stamp_mask_hash.toString("hex") ?? null,
    stampShape: cafe.stamp_shape,
    paidCents: Number(paid.total),
    payments: payments.map((payment) => ({
      id: payment.id,
      amountCents: payment.amount_cents,
      paidOn: payment.paid_on,
      method: payment.method,
      reference: payment.reference,
      recordedAt: payment.created_at.toISOString(),
      voided: payment.voided_at === null || payment.void_reason === null ? null : { at: payment.voided_at.toISOString(), reason: payment.void_reason },
    })),
    owners: owners.map((owner) => ({ email: owner.email, signedUpAt: owner.created_at.toISOString() })),
    openInvites: openInvites.map((invite) => ({ id: invite.id, createdAt: invite.created_at.toISOString(), expiresAt: invite.expires_at.toISOString() })),
  };
}

/** Today's date in UTC, "YYYY-MM-DD", moved by `days`. */
const utcDay = (days: number): string => new Date(Date.now() + days * 24 * HOUR * 1000).toISOString().slice(0, 10);

/**
 * The operator's admin screen (AC 39), under `/api/admin`: signing in with an operator account (made by
 * create-operator), new cafés and their owner signup links (as create-invite makes), each café's plan and the
 * payments it made by hand. Operator routes answer 403 to owners and
 * devices. The operator may act on any café, so a café id here comes from the route, checked against the cafés that
 * exist; each café is then read and changed in its own withCafe, and every change goes in that café's audit log.
 */
export function adminRoutes(app: FastifyInstance, options: AdminRoutesOptions, done: (error?: Error) => void): void {
  const { db, background, dashboardUrl } = options;
  const limits = {
    loginPerIp: new RateLimiter(20, 15 * MINUTE * 1000),
    // As for owners (owner-auth.ts): failures only, per account and address, with a looser cap per account.
    loginFailuresPerAccountAndIp: new RateLimiter(5, 15 * MINUTE * 1000),
    loginFailuresPerAccount: new RateLimiter(50, HOUR * 1000),
    loginKnownAccountAndIp: new RateLimiter(1, 30 * DAY * 1000),
    passwordChangePerOperator: new RateLimiter(10, 15 * MINUTE * 1000),
    logoUploadsPerOperator: new RateLimiter(LOGO_UPLOADS_PER_HOUR, HOUR * 1000),
  };

  function enforce(limiter: RateLimiter, key: string, reply: FastifyReply): void {
    const wait = limiter.hit(key);
    if (wait > 0) {
      throw rateLimited(reply, wait);
    }
  }

  /** The café of a route's id, inside withCafe; NOT_FOUND when there is none. */
  async function withListedCafe<T>(cafeId: string, work: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    return withCafe(db, cafeId, async (trx) => {
      // Locked, so a plan change and a payment for the same café run one at a time.
      const found = await trx.selectFrom("cafes").select("id").where("id", "=", cafeId).forNoKeyUpdate().executeTakeFirst();
      if (found === undefined) {
        throw cafeNotFound();
      }
      return work(trx);
    });
  }

  app.post("/login", { config: { access: "public" } }, async (request, reply) => {
    const client = clientKey(request.ip);
    enforce(limits.loginPerIp, client, reply);
    const body = parseInput(loginRequestSchema, request.body);
    const accountAndClient = `${body.email} ${client}`;
    const operator = await withLookup(db, { operatorEmail: body.email }, (trx) =>
      trx.selectFrom("operators").select(["id", "password_hash", "password_changed_at"]).where("email", "=", body.email).executeTakeFirst(),
    );
    // The per-account cap does not bind an address this operator signed in from before (owner-auth.ts), so failures
    // sent from elsewhere cannot keep them out of the admin screen: an operator has no password reset to lift it.
    // The mark names the password it was earned with, so one replaced since (by create-operator too) has none.
    const known = operator !== undefined && limits.loginKnownAccountAndIp.check(knownKey(operator.id, operator.password_changed_at, client)) > 0;
    const wait = Math.max(limits.loginFailuresPerAccountAndIp.check(accountAndClient), known ? 0 : limits.loginFailuresPerAccount.check(body.email));
    if (wait > 0) {
      throw rateLimited(reply, wait);
    }
    // Counted as a failure now and refunded on success, so parallel attempts cannot all pass the check above.
    limits.loginFailuresPerAccountAndIp.hit(accountAndClient);
    limits.loginFailuresPerAccount.hit(body.email);
    // Checked even for an unknown email (against a throwaway hash), so the time taken tells nothing.
    const valid = await verifyPassword(operator?.password_hash, body.password);
    if (operator === undefined || !valid) {
      request.log.info({ operatorId: operator?.id ?? null }, "operator sign-in failed");
      // Recorded for an existing operator only, so the limits above bound the rows; an unknown email is in the log only.
      // After the response, never awaited: the write would otherwise make a known email answer later than an unknown one.
      if (operator !== undefined) {
        const log = request.log;
        background.run("operator-sign-in-failed-event", async () => {
          try {
            await withOperator(db, operator.id, (trx) => recordEvent(trx, operator.id, "operator.sign_in_failed", client));
          } catch (error) {
            log.error({ err: error, operatorId: operator.id }, "operator sign-in failure was not recorded");
          }
        });
      }
      throw wrongCredentials();
    }
    limits.loginFailuresPerAccountAndIp.refund(accountAndClient);
    limits.loginFailuresPerAccount.refund(body.email);
    const created = await withOperator(db, operator.id, async (trx) => {
      // Compared again under a lock, so a password replaced by create-operator meanwhile leaves no session behind.
      const current = await trx.selectFrom("operators").select("password_hash").where("id", "=", operator.id).forShare().executeTakeFirst();
      if (current?.password_hash !== operator.password_hash) {
        throw wrongCredentials();
      }
      await recordEvent(trx, operator.id, "operator.signed_in", client);
      return { token: await startSession(trx, operator.id), session: await loadSession(trx, operator.id) };
    });
    // Only now, after the locked comparison: a sign-in that lost to a password change earns no mark. Renewed each
    // time, so the 30 days count from the latest sign-in.
    limits.loginKnownAccountAndIp.restart(knownKey(operator.id, operator.password_changed_at, client));
    request.log.info({ operatorId: operator.id }, "operator signed in");
    return reply.header("set-cookie", operatorSessionCookie(created.token, OPERATOR_SESSION_ABSOLUTE_TIMEOUT_SECONDS)).send(created.session);
  });

  app.get("/session", { config: { access: "operator" } }, async (request) => {
    const operator = operatorOf(request);
    return withOperator(db, operator.operatorId, (trx) => loadSession(trx, operator.operatorId));
  });

  /** Ends every session of the operator, not only this one. Always clears the cookie. */
  app.post("/logout", { config: { access: "public" } }, async (request, reply) => {
    const token = readOperatorCookie(request.headers.cookie);
    const session = token === undefined ? undefined : await findOperatorSession(db, token);
    if (session !== undefined) {
      await withOperator(db, session.operatorId, async (trx) => {
        await trx.deleteFrom("operator_sessions").where("operator_id", "=", session.operatorId).execute();
        await recordEvent(trx, session.operatorId, "operator.signed_out", clientKey(request.ip));
      });
      request.log.info({ operatorId: session.operatorId }, "operator signed out");
    }
    return reply.code(204).header("set-cookie", clearedOperatorCookie).send();
  });

  /**
   * Changes the operator's password (as owners do, owner-auth.ts) and ends every session of theirs, this one
   * included. Operators belong to no café, so there is no café audit entry: the change goes in operator_events.
   */
  app.post("/password", { config: { access: "operator" } }, async (request, reply) => {
    const operator = operatorOf(request);
    enforce(limits.passwordChangePerOperator, operator.operatorId, reply);
    const body = parseInput(operatorPasswordChangeRequestSchema, request.body);
    refuseCommonPassword(body.newPassword, "newPassword");
    const current = await withOperator(db, operator.operatorId, (trx) =>
      trx.selectFrom("operators").select("password_hash").where("id", "=", operator.operatorId).executeTakeFirstOrThrow(),
    );
    if (!(await verifyPassword(current.password_hash, body.currentPassword))) {
      throw new ApiError("VALIDATION_FAILED", apiText("The current password is wrong. Check it and try again."), [{ path: "currentPassword", issue: apiText("The current password is wrong. Check it and try again.") }]);
    }
    const passwordHash = await hashPassword(body.newPassword);
    await withOperator(db, operator.operatorId, async (trx) => {
      // Compare-and-set: the current password was checked outside this transaction, so a new one from create-operator
      // in between must not be overwritten by someone holding the old password.
      const locked = await trx.selectFrom("operators").select("password_hash").where("id", "=", operator.operatorId).forNoKeyUpdate().executeTakeFirstOrThrow();
      if (locked.password_hash !== current.password_hash) {
        throw new ApiError("CONFLICT", apiText("Your password was changed somewhere else just now. Sign in again with the new password."));
      }
      await trx.updateTable("operators").set({ password_hash: passwordHash, password_changed_at: now() }).where("id", "=", operator.operatorId).execute();
      await trx.deleteFrom("operator_sessions").where("operator_id", "=", operator.operatorId).execute();
      await recordEvent(trx, operator.operatorId, "operator.password_changed", clientKey(request.ip));
    });
    request.log.info({ operatorId: operator.operatorId }, "operator password changed");
    return reply.code(204).header("set-cookie", clearedOperatorCookie).send();
  });

  /** Every café, oldest first. ponytail: one withCafe per café, unpaged; fine for the pilot's few cafés, page it past a few dozen. */
  app.get("/cafes", { config: { access: "operator" } }, async () => {
    const { rows } = await sql<{ cafe_id: string }>`SELECT cafe_id FROM cafes_for_operator()`.execute(db);
    const cafes: AdminCafe[] = [];
    for (const { cafe_id: cafeId } of rows) {
      const cafe = await withCafe(db, cafeId, (trx) => loadCafe(trx, cafeId));
      if (cafe !== undefined) {
        cafes.push(cafe);
      }
    }
    return { cafes };
  });

  /** A new owner invite for the café, audited as the operator's, with the café as the list shows it. */
  async function invite(trx: Transaction<Database>, cafeId: string, operatorId: string): Promise<AdminInvite> {
    const created = await insertInvite(trx, cafeId, { actorType: "operator", actorId: operatorId });
    const cafe = await loadCafe(trx, cafeId);
    if (cafe === undefined) {
      throw cafeNotFound();
    }
    // The link carries the invite's secret: it is in this no-store response only, never logged.
    return { cafe, link: inviteLink(dashboardUrl, created.token), expiresAt: created.expiresAt.toISOString() };
  }

  /**
   * Creates a café and its owner's signup link. The form makes the café's id, so a request sent again (its response
   * lost) creates the café once, and answers with a fresh link: the lost one stays valid until it expires or is used.
   */
  app.post("/cafes", { config: { access: "operator" } }, async (request, reply) => {
    const operator = operatorOf(request);
    const body = parseInput(cafeCreateSchema, request.body);
    const created = await withCafe(db, body.cafeId, async (trx) => {
      const inserted = await trx
        .insertInto("cafes")
        .values({ id: body.cafeId, name: body.name })
        .onConflict((conflict) => conflict.column("id").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (inserted === undefined) {
        const existing = await trx.selectFrom("cafes").select("name").where("id", "=", body.cafeId).forNoKeyUpdate().executeTakeFirst();
        if (existing?.name !== body.name) {
          throw new ApiError("CONFLICT", apiText("This café was already created with another name. Reload the page to see it, then create any other café as a new one."));
        }
      } else {
        await audit(trx, { cafeId: body.cafeId, actorType: "operator", actorId: operator.operatorId, action: "cafe.created", entityType: "cafe", entityId: body.cafeId });
      }
      return invite(trx, body.cafeId, operator.operatorId);
    });
    request.log.info({ cafeId: body.cafeId, operatorId: operator.operatorId }, "cafe created");
    return reply.code(201).send(created);
  });

  /** A fresh owner signup link for a café (a lost or expired one, or another owner). */
  app.post("/cafes/:id/invites", { config: { access: "operator" } }, async (request, reply) => {
    const operator = operatorOf(request);
    const { id } = parseInput(idParams, request.params);
    const created = await withListedCafe(id, (trx) => invite(trx, id, operator.operatorId));
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "owner invite created");
    return reply.code(201).send(created);
  });

  /**
   * Closes every signup link of the café still open, such as one sent to the wrong person: each is marked used, which
   * owner signup refuses as expired or used. One audit entry per link; with none open, nothing changes.
   */
  app.post("/cafes/:id/invites/revoke", { config: { access: "operator" } }, async (request) => {
    const operator = operatorOf(request);
    const { id } = parseInput(idParams, request.params);
    const cafe = await withListedCafe(id, async (trx) => {
      const revoked = await trx.updateTable("owner_invites").set({ used_at: now() }).where("used_at", "is", null).where("expires_at", ">", now()).returning("id").execute();
      for (const invite of revoked) {
        await audit(trx, { cafeId: id, actorType: "operator", actorId: operator.operatorId, action: "owner_invite.revoked", entityType: "owner_invite", entityId: invite.id });
      }
      return loadCafe(trx, id);
    });
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "owner invites revoked");
    return cafe;
  });

  /**
   * Changes a café: its plan (suspending it stops new customers joining, AC 39; its counter still syncs), its name, its
   * card colours and its stamp shape, each optional. A new name, colours or shape reach every pass of the café (its
   * triggers mark them).
   */
  app.patch("/cafes/:id", { config: { access: "operator" } }, async (request) => {
    const operator = operatorOf(request);
    const { id } = parseInput(idParams, request.params);
    const body = parseInput(adminCafeUpdateSchema, request.body);
    const actor = { cafeId: id, actorType: "operator" as const, actorId: operator.operatorId, entityType: "cafe", entityId: id };
    const cafe = await withListedCafe(id, async (trx) => {
      const before = await trx
        .selectFrom("cafes")
        .select(["plan", "name", "card_background", "card_foreground", "card_label", "stamp_shape"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      if (body.plan !== undefined && before.plan !== body.plan) {
        await trx.updateTable("cafes").set({ plan: body.plan }).where("id", "=", id).execute();
        await audit(trx, { ...actor, action: "cafe.plan_changed", changes: { from: before.plan, to: body.plan } });
      }
      const colors = body.cardColors;
      const colorsChanged =
        colors !== undefined && (colors.background !== before.card_background || colors.foreground !== before.card_foreground || colors.label !== before.card_label);
      const nameChanged = body.name !== undefined && body.name !== before.name;
      const shapeChanged = body.stampShape !== undefined && body.stampShape !== before.stamp_shape;
      if (shapeChanged) {
        await refuseLogoStampWithoutLogo(trx, id, body.stampShape);
      }
      if (nameChanged || colorsChanged || shapeChanged) {
        await trx
          .updateTable("cafes")
          .set({
            ...(nameChanged ? { name: body.name } : {}),
            ...(colorsChanged ? { card_background: colors.background, card_foreground: colors.foreground, card_label: colors.label } : {}),
            ...(shapeChanged ? { stamp_shape: body.stampShape } : {}),
          })
          .where("id", "=", id)
          .execute();
        await audit(trx, {
          ...actor,
          action: "cafe.updated",
          changes: { ...(nameChanged ? { name: body.name } : {}), ...(colorsChanged ? { cardColors: colors } : {}), ...(shapeChanged ? { stampShape: body.stampShape } : {}) },
        });
      }
      return loadCafe(trx, id);
    });
    request.log.info(
      { cafeId: id, operatorId: operator.operatorId, plan: body.plan, renamed: body.name !== undefined, colors: body.cardColors !== undefined, stampShape: body.stampShape },
      "cafe changed",
    );
    return cafe;
  });

  /** Sets a café's logo for every card (checked and resized before the transaction, logo-image.ts). */
  app.put("/cafes/:id/logo", { config: { access: "operator" }, bodyLimit: LOGO_BODY_LIMIT_BYTES }, async (request, reply) => {
    const operator = operatorOf(request);
    enforce(limits.logoUploadsPerOperator, operator.operatorId, reply);
    const { id } = parseInput(idParams, request.params);
    const body = parseInput(logoUploadSchema, request.body);
    const images = await processLogo(body.image);
    const cafe = await withListedCafe(id, async (trx) => {
      await setLogo(trx, id, images, { actorType: "operator", actorId: operator.operatorId });
      return loadCafe(trx, id);
    });
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "cafe logo set");
    return cafe;
  });

  /** Sets a café's "From picture" picture and draws its stamps from it (checked and cut before the transaction). */
  app.put("/cafes/:id/picture", { config: { access: "operator" }, bodyLimit: LOGO_BODY_LIMIT_BYTES }, async (request, reply) => {
    const operator = operatorOf(request);
    enforce(limits.logoUploadsPerOperator, operator.operatorId, reply);
    const { id } = parseInput(idParams, request.params);
    const body = parseInput(pictureUploadSchema, request.body);
    const picture = await processStampPicture(body.image);
    const cafe = await withListedCafe(id, async (trx) => {
      await setPicture(trx, id, picture, { actorType: "operator", actorId: operator.operatorId });
      return loadCafe(trx, id);
    });
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "cafe stamp picture set");
    return cafe;
  });

  /** Removes a café's "From picture" picture: a café drawing its stamps from it goes back to the circle. */
  app.delete("/cafes/:id/picture", { config: { access: "operator" } }, async (request) => {
    const operator = operatorOf(request);
    const { id } = parseInput(idParams, request.params);
    const cafe = await withListedCafe(id, async (trx) => {
      await unsetPicture(trx, id, { actorType: "operator", actorId: operator.operatorId });
      return loadCafe(trx, id);
    });
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "cafe stamp picture removed");
    return cafe;
  });

  /** Removes a café's logo: its cards show the product's again. */
  app.delete("/cafes/:id/logo", { config: { access: "operator" } }, async (request) => {
    const operator = operatorOf(request);
    const { id } = parseInput(idParams, request.params);
    const cafe = await withListedCafe(id, async (trx) => {
      await unsetLogo(trx, id, { actorType: "operator", actorId: operator.operatorId });
      return loadCafe(trx, id);
    });
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "cafe logo removed");
    return cafe;
  });

  /** Records a payment the café made by hand (AC 39). Payments are never changed or deleted; one recorded by mistake is voided (below). */
  app.post("/cafes/:id/payments", { config: { access: "operator" } }, async (request, reply) => {
    const operator = operatorOf(request);
    const { id } = parseInput(idParams, request.params);
    const body = parseInput(paymentRecordSchema, request.body);
    // A day either side of UTC covers every time zone; the service started in 2026.
    if (body.paidOn > utcDay(1) || body.paidOn < "2026-01-01") {
      throw new ApiError("VALIDATION_FAILED", apiText("Use the day the café paid, from 2026 up to today."), [{ path: "paidOn", issue: apiText("Use the day the café paid, from 2026 up to today.") }]);
    }
    const cafe = await withListedCafe(id, async (trx) => {
      // Payments cannot be removed, so a form sent again (its response lost) must not record a second one.
      const payment = await trx
        .insertInto("cafe_payments")
        .values({
          id: body.paymentId,
          cafe_id: id,
          amount_cents: body.amountCents,
          paid_on: body.paidOn,
          method: body.method,
          reference: body.reference,
          operator_id: operator.operatorId,
        })
        .onConflict((conflict) => conflict.column("id").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (payment === undefined) {
        const recorded = await trx
          .selectFrom("cafe_payments")
          .select(["amount_cents", sql<string>`to_char(paid_on, 'YYYY-MM-DD')`.as("paid_on"), "method", "reference"])
          .where("id", "=", body.paymentId)
          .executeTakeFirst();
        // Undefined too when the id is another café's payment, which this café cannot see.
        if (
          recorded?.amount_cents !== body.amountCents ||
          recorded.paid_on !== body.paidOn ||
          recorded.method !== body.method ||
          recorded.reference !== body.reference
        ) {
          throw new ApiError("CONFLICT", apiText("This payment was already recorded with other details. Reload the page to see it, then record any other payment as a new one."));
        }
        return loadCafe(trx, id);
      }
      await audit(trx, {
        cafeId: id,
        actorType: "operator",
        actorId: operator.operatorId,
        action: "cafe.payment_recorded",
        entityType: "cafe_payment",
        entityId: payment.id,
        changes: { amountCents: body.amountCents, paidOn: body.paidOn, method: body.method },
      });
      return loadCafe(trx, id);
    });
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "cafe payment recorded");
    return reply.code(201).send(cafe);
  });

  /**
   * Voids a payment recorded by mistake, once and for good, with the operator's reason: it stays listed, struck through,
   * and no longer counts toward what the café paid. A payment voided by mistake is recorded again as a new one.
   */
  app.post("/cafes/:id/payments/:paymentId/void", { config: { access: "operator" } }, async (request) => {
    const operator = operatorOf(request);
    const { id, paymentId } = parseInput(paymentParams, request.params);
    const body = parseInput(paymentVoidSchema, request.body);
    const cafe = await withListedCafe(id, async (trx) => {
      // Not found too when the id is another café's payment, which this café cannot see.
      const payment = await trx.selectFrom("cafe_payments").select("amount_cents").where("id", "=", paymentId).executeTakeFirst();
      if (payment === undefined) {
        throw paymentNotFound();
      }
      // Sent again (its response lost), or voided meanwhile: the first void and its reason stay.
      const voided = await trx
        .insertInto("cafe_payment_voids")
        .values({ payment_id: paymentId, cafe_id: id, reason: body.reason, operator_id: operator.operatorId })
        .onConflict((conflict) => conflict.column("payment_id").doNothing())
        .returning("payment_id")
        .executeTakeFirst();
      if (voided !== undefined) {
        // The reason is the operator's free text, so it stays out of the audit log.
        await audit(trx, {
          cafeId: id,
          actorType: "operator",
          actorId: operator.operatorId,
          action: "cafe.payment_voided",
          entityType: "cafe_payment",
          entityId: paymentId,
          changes: { amountCents: payment.amount_cents },
        });
      }
      return loadCafe(trx, id);
    });
    request.log.info({ cafeId: id, operatorId: operator.operatorId }, "cafe payment voided");
    return cafe;
  });

  done();
}
