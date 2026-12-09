import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { syncResponseSchema } from "@cafe-loyalty/shared";
import type { LightMyRequestResponse } from "fastify";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { hashToken } from "./credentials.js";
import { STAMP_MASK_VERSION } from "./logo-image.js";
import { recutStampMasks } from "./logo-routes.js";
import { setOperatorPassword } from "./operators.js";
import { DASHBOARD_URL, PASSWORD, cookieToken, signedEvent, useApiHarness, withBearer, withCookie } from "./testing/api-harness.js";

const context = useApiHarness();
const { harness, signUp, pairDevice, issueCard, auditActions } = context;

const formBody = (fields: Record<string, string>) => ({
  headers: { "content-type": "application/x-www-form-urlencoded" },
  payload: new URLSearchParams(fields).toString(),
});

function operatorToken(response: LightMyRequestResponse): string {
  const header = response.headers["set-cookie"];
  const match = /^__Host-cl_operator=([A-Za-z0-9_-]{43});/.exec(String(Array.isArray(header) ? header[0] : header));
  if (match?.[1] === undefined) {
    throw new Error(`No operator cookie in the response (status ${String(response.statusCode)}).`);
  }
  return match[1];
}

/** A harness app with a café (owner, order type, barista, paired counter) and a signed-in operator. */
async function adminApp() {
  const h = await harness();
  const owner = await signUp(h.app);
  const asOwner = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload: Record<string, unknown> = {}) =>
    h.app.inject({ method, url, headers: withCookie(owner.session), ...(method === "GET" ? {} : { payload }) });
  const coffee =
    (await asOwner("POST", "/api/cafe/order-types", { nameAr: "قهوة", nameEn: "Coffee", priceCents: 300, costCents: 90, stampsEarned: 1, active: true })).json<{ orderTypes: { id: string }[] }>()
      .orderTypes[0]?.id ?? "missing";
  const staffId = (await asOwner("POST", "/api/staff", { name: "Rami", pin: "482913" })).json<{ staff: { id: string }[] }>().staff[0]?.id ?? "missing";
  const device = await pairDevice(h.app, owner);
  const email = `operator-${randomUUID()}@example.com`;
  const { password } = await setOperatorPassword(context.testDb.migrator.db, email);
  const login = await h.app.inject({ method: "POST", url: "/api/admin/login", payload: { email, password } });
  expect(login.statusCode).toBe(200);
  const operator = operatorToken(login);
  const asOperator = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload: Record<string, unknown> = {}) =>
    h.app.inject({ method, url, headers: { cookie: `__Host-cl_operator=${operator}` }, ...(method === "GET" ? {} : { payload }) });
  return { ...h, owner, asOwner, coffee, staffId, device, email, password, operator, asOperator };
}

let sequence = 0;
async function stamp(app: Awaited<ReturnType<typeof adminApp>>, qr: string): Promise<string> {
  sequence += 1;
  const event = await signedEvent(app.device, {
    eventId: randomUUID(),
    staffId: app.staffId,
    sequence,
    schemaVersion: 1,
    type: "visit.recorded",
    occurredAt: new Date().toISOString(),
    payload: { card: { kind: "qr", token: qr }, items: [{ orderTypeId: app.coffee, quantity: 1, unitPriceCents: 300, unitCostCents: 90, catalogVersion: 1 }], totalCents: 300 },
  });
  const response = await app.app.inject({ method: "POST", url: "/api/device/sync", headers: withBearer(app.device.accessToken), payload: { events: [event] } });
  return syncResponseSchema.parse(response.json()).results[0]?.code ?? "missing";
}

describe("operator accounts (AC 39)", () => {
  it("sign in with the password create-operator printed, and sign out of every session", async () => {
    const app = await adminApp();
    expect((await app.asOperator("GET", "/api/admin/session")).json()).toMatchObject({ operator: { email: app.email } });
    const wrong = await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password: "not the password" } });
    expect(wrong.statusCode).toBe(401);
    const unknown = await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: "nobody@example.com", password: app.password } });
    expect(unknown.json()).toEqual(wrong.json());
    // An owner's login does not take an operator's credentials, nor the other way round.
    expect((await app.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: app.email, password: app.password } })).statusCode).toBe(401);

    const second = operatorToken(await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password: app.password } }));
    const loggedOut = await app.app.inject({ method: "POST", url: "/api/admin/logout", headers: { cookie: `__Host-cl_operator=${second}`, "content-type": "application/json" }, payload: {} });
    expect(loggedOut.statusCode).toBe(204);
    expect(String(loggedOut.headers["set-cookie"])).toContain("__Host-cl_operator=; ");
    expect((await app.asOperator("GET", "/api/admin/session")).statusCode).toBe(401);
    // Each of these is kept, with where it came from; the unknown email's failure is no operator's, so it is not.
    // The failure is written after its response (so its timing tells nothing), so the rows are compared sorted.
    await app.background.drain();
    const { rows } = await context.admin.query<{ action: string; client: string }>(
      "SELECT action, client FROM app.operator_events WHERE operator_id = (SELECT id FROM app.operators WHERE email = $1) ORDER BY id",
      [app.email],
    );
    expect(rows.map((row) => row.action).sort()).toEqual(["operator.sign_in_failed", "operator.signed_in", "operator.signed_in", "operator.signed_out"]);
    expect(new Set(rows.map((row) => row.client))).toEqual(new Set(["127.0.0.1"]));
  });

  it("keep the per-account cap off an address they signed in from, so failures from elsewhere cannot lock them out", async () => {
    const app = await adminApp();
    const login = (password: string, remoteAddress: string) => app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password }, remoteAddress });
    expect((await login(app.password, "198.51.100.200")).statusCode).toBe(200);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await login("not the password", `198.51.100.${String(10 + Math.floor(attempt / 5))}`);
    }
    expect((await login(app.password, "198.51.100.250")).statusCode).toBe(429);
    expect((await login(app.password, "198.51.100.200")).statusCode).toBe(200);
    // The mark belongs to the password it was earned with: one that create-operator replaced (in another process,
    // which cannot reach this server's memory) has none, so the cap applies to that address again.
    const replaced = await setOperatorPassword(context.testDb.migrator.db, app.email);
    expect((await login(replaced.password, "198.51.100.200")).statusCode).toBe(429);
  });

  it("lose every session and the old password when create-operator runs again", async () => {
    const app = await adminApp();
    const replaced = await setOperatorPassword(context.testDb.migrator.db, app.email);
    expect(replaced.created).toBe(false);
    expect(replaced.password).not.toBe(app.password);
    expect((await app.asOperator("GET", "/api/admin/session")).statusCode).toBe(401);
    expect((await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password: app.password } })).statusCode).toBe(401);
    expect((await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password: replaced.password } })).statusCode).toBe(200);
  });

  it("are created by create-operator only through the migrator's connection, which alone may act as the owner role", async () => {
    // The app role cannot switch to the owner role; that it cannot insert an operator itself either (migration 0022)
    // is checked in packages/db (operators.integration.test.ts).
    const email = `operator-${randomUUID()}@example.com`;
    await expect(setOperatorPassword(context.testDb.app.db, email)).rejects.toMatchObject({ code: "42501" });
    const { rows } = await context.admin.query("SELECT 1 FROM app.operators WHERE email = $1", [email]);
    expect(rows).toEqual([]);
  });

  it("end after 2 hours without a request or 12 hours after sign-in, and stay alive while used", async () => {
    const app = await adminApp();
    const age = (column: "last_seen_at" | "expires_at", interval: string) =>
      context.admin.query(`UPDATE app.operator_sessions SET ${column} = now() ${interval} WHERE token_hash = $1`, [hashToken(app.operator)]);
    // Just under the idle limit: still signed in, and the request counts as activity.
    await age("last_seen_at", "- interval '1 hour 59 minutes'");
    expect((await app.asOperator("GET", "/api/admin/session")).statusCode).toBe(200);
    const { rows } = await context.admin.query<{ idle: number }>("SELECT extract(epoch FROM now() - last_seen_at)::int AS idle FROM app.operator_sessions WHERE token_hash = $1", [
      hashToken(app.operator),
    ]);
    expect(rows[0]?.idle).toBeLessThan(60);
    await age("last_seen_at", "- interval '2 hours 1 minute'");
    const idle = await app.asOperator("GET", "/api/admin/session");
    expect(idle.statusCode).toBe(401);
    expect(String(idle.headers["set-cookie"])).toContain("__Host-cl_operator=; ");

    const fresh = await adminApp();
    // Sign-in sets the 12-hour end, on the session and on the cookie.
    const { rows: lifetimes } = await context.admin.query<{ hours: number }>(
      "SELECT round(extract(epoch FROM expires_at - created_at) / 3600)::int AS hours FROM app.operator_sessions WHERE token_hash = $1",
      [hashToken(fresh.operator)],
    );
    expect(lifetimes).toEqual([{ hours: 12 }]);
    const signIn = await fresh.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: fresh.email, password: fresh.password } });
    expect(String(signIn.headers["set-cookie"])).toContain("Max-Age=43200");
    await context.admin.query("UPDATE app.operator_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [hashToken(fresh.operator)]);
    expect((await fresh.asOperator("GET", "/api/admin/session")).statusCode).toBe(401);
  });

  it("limit failed sign-ins per account and address, without counting the right password", async () => {
    const app = await adminApp();
    const login = (password: string) => app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password }, remoteAddress: "198.51.100.9" });
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect((await login("not the password")).statusCode).toBe(401);
    }
    // A right password is refunded, so it does not use up the fifth try.
    expect((await login(app.password)).statusCode).toBe(200);
    expect((await login("not the password")).statusCode).toBe(401);
    const blocked = await login(app.password);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
    // Another address is not blocked by this one.
    expect((await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password: app.password }, remoteAddress: "198.51.100.10" })).statusCode).toBe(200);
  });

  it("change their password with the current one, ending every session, and refuse a wrong one by its field", async () => {
    const app = await adminApp();
    const second = operatorToken(await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password: app.password } }));
    const wrong = await app.asOperator("POST", "/api/admin/password", { currentPassword: "not the password", newPassword: "a brand new password" });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ code: "VALIDATION_FAILED", details: [{ path: "currentPassword" }] });
    expect((await app.asOperator("POST", "/api/admin/password", { currentPassword: app.password, newPassword: "short" })).statusCode).toBe(400);
    // Operators need 16 characters, and nothing from the common-password list.
    const fifteen = await app.asOperator("POST", "/api/admin/password", { currentPassword: app.password, newPassword: "fifteen chars!!" });
    expect(fifteen.json()).toMatchObject({ code: "VALIDATION_FAILED", details: [{ path: "newPassword", issue: "Use at least 16 characters." }] });
    // Whichever listed password is long enough, so the test holds whatever the list holds.
    const listed = readFileSync(new URL("../assets/common-passwords/common-passwords.txt", import.meta.url), "utf8")
      .split("\n")
      .find((line) => Array.from(line).length >= 16);
    const common = await app.asOperator("POST", "/api/admin/password", { currentPassword: app.password, newPassword: listed?.toUpperCase() });
    expect(common.json()).toMatchObject({ code: "VALIDATION_FAILED", details: [{ path: "newPassword", issue: "This password is too common. Choose another." }] });
    // A refused change leaves the session alone.
    expect((await app.asOperator("GET", "/api/admin/session")).statusCode).toBe(200);

    expect((await app.asOperator("POST", "/api/admin/password", { currentPassword: "not the password", newPassword: "sixteen chars!!!" })).json()).toMatchObject({
      details: [{ path: "currentPassword" }],
    });
    const changed = await app.asOperator("POST", "/api/admin/password", { currentPassword: app.password, newPassword: "a brand new password" });
    expect(changed.statusCode).toBe(204);
    expect(String(changed.headers["set-cookie"])).toContain("__Host-cl_operator=; ");
    expect((await app.asOperator("GET", "/api/admin/session")).statusCode).toBe(401);
    expect((await app.app.inject({ method: "GET", url: "/api/admin/session", headers: { cookie: `__Host-cl_operator=${second}` } })).statusCode).toBe(401);
    expect((await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password: app.password } })).statusCode).toBe(401);
    expect((await app.app.inject({ method: "POST", url: "/api/admin/login", payload: { email: app.email, password: "a brand new password" } })).statusCode).toBe(200);
    const { rows } = await context.admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.operator_events WHERE action = 'operator.password_changed' AND operator_id = (SELECT id FROM app.operators WHERE email = $1)",
      [app.email],
    );
    expect(rows).toEqual([{ n: 1 }]);
  });

  it("limit password changes per operator", async () => {
    const app = await adminApp();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      statuses.push((await app.asOperator("POST", "/api/admin/password", { currentPassword: "not the password", newPassword: "a brand new password" })).statusCode);
    }
    expect(statuses.slice(0, 10).every((status) => status === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("answer 401 without an operator session, and 403 to an owner or a device, on every operator route", async () => {
    const app = await adminApp();
    const operatorRoutes = app.routes.filter((route) => route.access === "operator" && route.method !== "HEAD");
    expect(operatorRoutes.map((route) => `${route.method} ${route.url}`).sort()).toEqual([
      "DELETE /api/admin/cafes/:id/logo",
      "DELETE /api/admin/cafes/:id/members/:cardId",
      "DELETE /api/admin/cafes/:id/picture",
      "GET /api/admin/cafes",
      "GET /api/admin/session",
      "PATCH /api/admin/cafes/:id",
      "POST /api/admin/cafes",
      "POST /api/admin/cafes/:id/invites",
      "POST /api/admin/cafes/:id/invites/revoke",
      "POST /api/admin/cafes/:id/members",
      "POST /api/admin/cafes/:id/payments",
      "POST /api/admin/cafes/:id/payments/:paymentId/void",
      "POST /api/admin/password",
      "PUT /api/admin/cafes/:id/logo",
      "PUT /api/admin/cafes/:id/picture",
    ]);
    for (const route of operatorRoutes) {
      const call = (headers: Record<string, string>) =>
        app.app.inject({ method: route.method as "GET", url: route.url.replace(":id", app.owner.cafeId), headers, ...(route.method === "GET" ? {} : { payload: {} }) });
      const results = {
        none: (await call({})).statusCode,
        owner: (await call(withCookie(app.owner.session))).statusCode,
        device: (await call(withBearer(app.device.accessToken))).statusCode,
      };
      expect({ route: `${route.method} ${route.url}`, ...results }).toEqual({ route: `${route.method} ${route.url}`, none: 401, owner: 403, device: 403 });
    }
  });
});

describe("the admin screen (AC 39)", () => {
  it("lists every café, sets its plan and records its payments, in the café's audit log", async () => {
    const app = await adminApp();
    const listed = (await app.asOperator("GET", "/api/admin/cafes")).json<{ cafes: { id: string; plan: string }[] }>().cafes;
    expect(listed.find((cafe) => cafe.id === app.owner.cafeId)).toMatchObject({ name: "Café Test", plan: "pilot", paidCents: 0, payments: [] });

    const active = await app.asOperator("PATCH", `/api/admin/cafes/${app.owner.cafeId}`, { plan: "active" });
    expect(active.json()).toMatchObject({ id: app.owner.cafeId, plan: "active" });
    expect((await app.asOperator("PATCH", `/api/admin/cafes/${app.owner.cafeId}`, { plan: "free" })).statusCode).toBe(400);

    const paid = await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/payments`, { paymentId: randomUUID(), amountCents: 2500, paidOn: "2026-10-01", method: "whish", reference: " W-1042 " });
    expect(paid.statusCode).toBe(201);
    await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/payments`, { paymentId: randomUUID(), amountCents: 1000, paidOn: "2026-10-05", method: "cash" });
    expect((await app.asOperator("GET", "/api/admin/cafes")).json<{ cafes: { id: string }[] }>().cafes.find((cafe) => cafe.id === app.owner.cafeId)).toMatchObject({
      plan: "active",
      paidCents: 3500,
      payments: [
        { amountCents: 1000, paidOn: "2026-10-05", method: "cash", reference: null },
        { amountCents: 2500, paidOn: "2026-10-01", method: "whish", reference: "W-1042" },
      ],
    });
    for (const wrong of [
      { amountCents: 0, paidOn: "2026-10-01", method: "cash" },
      { amountCents: 100, paidOn: "2026-02-30", method: "cash" },
      { amountCents: 100, paidOn: "2099-01-01", method: "cash" },
      { amountCents: 100, paidOn: "2025-12-31", method: "cash" },
      { amountCents: 100, paidOn: "2026-10-01", method: "card" },
    ]) {
      expect((await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/payments`, { paymentId: randomUUID(), ...wrong })).statusCode).toBe(400);
    }
    expect((await app.asOperator("PATCH", `/api/admin/cafes/${randomUUID()}`, { plan: "active" })).statusCode).toBe(404);
    expect((await app.asOperator("POST", `/api/admin/cafes/${randomUUID()}/payments`, { paymentId: randomUUID(), amountCents: 100, paidOn: "2026-10-01", method: "cash" })).statusCode).toBe(404);

    const actions = await auditActions(app.owner.cafeId);
    expect(actions.filter((action) => action === "cafe.plan_changed" || action === "cafe.payment_recorded")).toEqual(["cafe.plan_changed", "cafe.payment_recorded", "cafe.payment_recorded"]);
    const { rows } = await context.admin.query<{ action: string; actor_type: string; actor_id: string; changes: unknown }>(
      "SELECT action, actor_type, actor_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action IN ('cafe.plan_changed', 'cafe.payment_recorded') ORDER BY id",
      [app.owner.cafeId],
    );
    const operatorId = (await app.asOperator("GET", "/api/admin/session")).json<{ operator: { id: string } }>().operator.id;
    // The payment's reference is the operator's free text, so it stays out of the audit log.
    expect(rows).toEqual([
      { action: "cafe.plan_changed", actor_type: "operator", actor_id: operatorId, changes: { from: "pilot", to: "active" } },
      { action: "cafe.payment_recorded", actor_type: "operator", actor_id: operatorId, changes: { amountCents: 2500, paidOn: "2026-10-01", method: "whish" } },
      { action: "cafe.payment_recorded", actor_type: "operator", actor_id: operatorId, changes: { amountCents: 1000, paidOn: "2026-10-05", method: "cash" } },
    ]);
    // The same plan again changes nothing and writes no entry.
    expect((await app.asOperator("PATCH", `/api/admin/cafes/${app.owner.cafeId}`, { plan: "active" })).json()).toMatchObject({ plan: "active" });
    expect((await auditActions(app.owner.cafeId)).filter((action) => action === "cafe.plan_changed")).toHaveLength(1);
  });

  it("creates a café with a signup link its owner signs up with, once when sent again, in the café's audit log", async () => {
    const app = await adminApp();
    const cafeId = randomUUID();
    const created = await app.asOperator("POST", "/api/admin/cafes", { cafeId, name: "  Café Nouveau  " });
    expect(created.statusCode).toBe(201);
    const body = created.json<{ cafe: { id: string; name: string; plan: string }; link: string; expiresAt: string }>();
    expect(body.cafe).toMatchObject({ id: cafeId, name: "Café Nouveau", plan: "pilot", paidCents: 0, payments: [] });
    const link = new URL(body.link);
    expect(`${link.origin}${link.pathname}`).toBe(new URL("/signup", DASHBOARD_URL).toString());
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(6.9 * 24 * 60 * 60 * 1000);
    // Sent again (its response lost): the same café, with a fresh link.
    const again = await app.asOperator("POST", "/api/admin/cafes", { cafeId, name: "Café Nouveau" });
    expect(again.statusCode).toBe(201);
    expect(again.json<{ link: string }>().link).not.toBe(body.link);
    expect((await app.asOperator("POST", "/api/admin/cafes", { cafeId, name: "Another name" })).json()).toMatchObject({ code: "CONFLICT" });
    // An existing café's id with another name never renames it.
    expect((await app.asOperator("POST", "/api/admin/cafes", { cafeId: app.owner.cafeId, name: "Another name" })).statusCode).toBe(409);
    for (const wrong of [{ cafeId, name: "   " }, { cafeId, name: "x".repeat(121) }, { cafeId: "not-a-uuid", name: "Café" }, { name: "Café" }]) {
      expect((await app.asOperator("POST", "/api/admin/cafes", wrong)).statusCode).toBe(400);
    }
    const listed = (await app.asOperator("GET", "/api/admin/cafes")).json<{ cafes: { id: string }[] }>().cafes;
    expect(listed.filter((cafe) => cafe.id === cafeId)).toHaveLength(1);

    // Either link signs an owner up for the new café, once.
    for (const sentLink of [body.link, again.json<{ link: string }>().link]) {
      const token = new URLSearchParams(new URL(sentLink).hash.slice(1)).get("invite");
      const signUpWith = () =>
        app.app.inject({ method: "POST", url: "/api/auth/signup", payload: { inviteToken: token, email: `owner-${randomUUID()}@example.com`, password: PASSWORD } });
      const signup = await signUpWith();
      expect(signup.statusCode).toBe(201);
      expect((await app.app.inject({ method: "GET", url: "/api/cafe", headers: withCookie(cookieToken(signup)) })).json()).toMatchObject({ cafe: { id: cafeId } });
      expect((await signUpWith()).statusCode).not.toBe(201);
    }

    const operatorId = (await app.asOperator("GET", "/api/admin/session")).json<{ operator: { id: string } }>().operator.id;
    const { rows } = await context.admin.query<{ action: string; actor_type: string; actor_id: string; changes: unknown }>(
      "SELECT action, actor_type, actor_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action IN ('cafe.created', 'owner_invite.created') ORDER BY id",
      [cafeId],
    );
    expect(rows).toEqual([
      { action: "cafe.created", actor_type: "operator", actor_id: operatorId, changes: {} },
      { action: "owner_invite.created", actor_type: "operator", actor_id: operatorId, changes: {} },
      { action: "owner_invite.created", actor_type: "operator", actor_id: operatorId, changes: {} },
    ]);
  });

  it("gives an existing café a fresh signup link, and none to a café that does not exist", async () => {
    const app = await adminApp();
    const fresh = await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/invites`);
    expect(fresh.statusCode).toBe(201);
    const body = fresh.json<{ cafe: { id: string }; link: string }>();
    expect(body.cafe).toMatchObject({ id: app.owner.cafeId, name: "Café Test" });
    const token = new URLSearchParams(new URL(body.link).hash.slice(1)).get("invite");
    // Another owner for the café.
    const signup = await app.app.inject({ method: "POST", url: "/api/auth/signup", payload: { inviteToken: token, email: `owner-${randomUUID()}@example.com`, password: PASSWORD } });
    expect(signup.statusCode).toBe(201);
    expect((await app.asOperator("POST", `/api/admin/cafes/${randomUUID()}/invites`)).statusCode).toBe(404);
    expect((await auditActions(app.owner.cafeId)).filter((action) => action === "owner_invite.created")).toHaveLength(2);
  });

  it("shows the café's owners and open signup links, and revokes the open ones, in the audit log", async () => {
    const app = await adminApp();
    interface Listed {
      owners: { email: string; signedUpAt: string }[];
      openInvites: { id: string; createdAt: string; expiresAt: string }[];
    }
    const listed = async () => (await app.asOperator("GET", "/api/admin/cafes")).json<{ cafes: (Listed & { id: string })[] }>().cafes.find((cafe) => cafe.id === app.owner.cafeId);
    const before = await listed();
    // signUp used the café's first link, so it has one owner and no open link.
    expect(before?.owners).toHaveLength(1);
    expect(before?.owners[0]?.email).toMatch(/@example\.com$/);
    expect(before?.openInvites).toEqual([]);

    const links: string[] = [];
    for (let made = 0; made < 4; made += 1) {
      links.push((await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/invites`)).json<{ link: string }>().link);
    }
    const tokenOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("invite") ?? "";
    const signUpWith = (link: string, email = `owner-${randomUUID()}@example.com`) =>
      app.app.inject({ method: "POST", url: "/api/auth/signup", payload: { inviteToken: tokenOf(link), email, password: PASSWORD } });
    const setExpiry = async (link: string, expiresAt: string) =>
      (await context.admin.query<{ id: string }>("UPDATE app.owner_invites SET expires_at = now() + $2::interval WHERE token_hash = $1 RETURNING id", [hashToken(tokenOf(link)), expiresAt])).rows[0]?.id;
    // One used, one expired: neither is open. The last one made expires first, so it is listed first.
    const secondOwner = `owner-${randomUUID()}@example.com`;
    expect((await signUpWith(links[0] ?? "", secondOwner)).statusCode).toBe(201);
    await setExpiry(links[1] ?? "", "-1 second");
    const soonest = (await setExpiry(links[3] ?? "", "1 hour")) ?? "missing";
    const later = (await setExpiry(links[2] ?? "", "7 days")) ?? "missing";
    const open = await listed();
    expect(open?.owners.map((owner) => owner.email)).toEqual([before?.owners[0]?.email, secondOwner]);
    expect(Date.parse(open?.owners[1]?.signedUpAt ?? "")).toBeGreaterThan(Date.parse(open?.owners[0]?.signedUpAt ?? ""));
    expect(open?.openInvites.map((invite) => invite.id)).toEqual([soonest, later]);

    const revoked = await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/invites/revoke`);
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json<Listed>().openInvites).toEqual([]);
    expect((await signUpWith(links[2] ?? "")).json()).toMatchObject({ code: "LINK_EXPIRED" });
    // Nothing left open: the same answer, no new entry.
    expect((await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/invites/revoke`)).statusCode).toBe(200);
    expect((await app.asOperator("POST", `/api/admin/cafes/${randomUUID()}/invites/revoke`)).statusCode).toBe(404);

    const operatorId = (await app.asOperator("GET", "/api/admin/session")).json<{ operator: { id: string } }>().operator.id;
    const { rows } = await context.admin.query<{ actor_type: string; actor_id: string; entity_id: string; changes: unknown }>(
      "SELECT actor_type, actor_id, entity_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'owner_invite.revoked' ORDER BY entity_id",
      [app.owner.cafeId],
    );
    expect(rows).toEqual(
      [soonest, later].sort().map((entityId) => ({ actor_type: "operator", actor_id: operatorId, entity_id: entityId, changes: {} })),
    );
  });

  it("voids a payment once with its reason, keeping it listed but out of the total, in the audit log without the reason", async () => {
    const app = await adminApp();
    const payments = `/api/admin/cafes/${app.owner.cafeId}/payments`;
    const wrong = { paymentId: randomUUID(), amountCents: 2500, paidOn: "2026-10-01", method: "cash" };
    const right = { paymentId: randomUUID(), amountCents: 1000, paidOn: "2026-10-02", method: "whish" };
    await app.asOperator("POST", payments, wrong);
    await app.asOperator("POST", payments, right);

    const voided = await app.asOperator("POST", `${payments}/${wrong.paymentId}/void`, { reason: "  Typed the wrong amount " });
    expect(voided.statusCode).toBe(200);
    const after = voided.json<{ paidCents: number; payments: { id: string; voided: { at: string; reason: string } | null }[] }>();
    expect(after.paidCents).toBe(1000);
    expect(after.payments.map((payment) => [payment.id, payment.voided?.reason ?? null])).toEqual([
      [right.paymentId, null],
      [wrong.paymentId, "Typed the wrong amount"],
    ]);

    // Sent again (its response lost), or with another reason: the first void stays, once in the audit log.
    const again = await app.asOperator("POST", `${payments}/${wrong.paymentId}/void`, { reason: "Another reason" });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ paidCents: 1000, payments: [{ voided: null }, { voided: { reason: "Typed the wrong amount", at: after.payments[1]?.voided?.at } }] });
    const { rows } = await context.admin.query<{ actor_type: string; entity_id: string; changes: unknown }>(
      "SELECT actor_type, entity_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'cafe.payment_voided'",
      [app.owner.cafeId],
    );
    expect(rows).toEqual([{ actor_type: "operator", entity_id: wrong.paymentId, changes: { amountCents: 2500 } }]);
    expect(JSON.stringify(rows)).not.toContain("wrong amount");

    for (const reason of ["", "   ", "x".repeat(201)]) {
      const refused = await app.asOperator("POST", `${payments}/${right.paymentId}/void`, { reason });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ code: "VALIDATION_FAILED", details: [{ path: "reason" }] });
    }
    expect((await app.asOperator("POST", `${payments}/${right.paymentId}/void`, {})).statusCode).toBe(400);
    // An unknown payment, another café's payment, an unknown café: none is voided.
    const other = await signUp(app.app);
    const theirs = { paymentId: randomUUID(), amountCents: 500, paidOn: "2026-10-03", method: "cash" };
    await app.asOperator("POST", `/api/admin/cafes/${other.cafeId}/payments`, theirs);
    expect((await app.asOperator("POST", `${payments}/${randomUUID()}/void`, { reason: "No such payment" })).statusCode).toBe(404);
    expect((await app.asOperator("POST", `${payments}/${theirs.paymentId}/void`, { reason: "Not this café's" })).statusCode).toBe(404);
    expect((await app.asOperator("POST", `/api/admin/cafes/${randomUUID()}/payments/${right.paymentId}/void`, { reason: "No such café" })).statusCode).toBe(404);
    expect((await app.asOperator("POST", `${payments}/not-a-uuid/void`, { reason: "Bad id" })).statusCode).toBe(400);
    expect((await app.asOperator("GET", "/api/admin/cafes")).json<{ cafes: { id: string; paidCents: number }[] }>().cafes.find((cafe) => cafe.id === other.cafeId)?.paidCents).toBe(500);
  });

  it("records a payment sent again (its response lost) once, and refuses the same id with other details", async () => {
    const app = await adminApp();
    const payment = { paymentId: randomUUID(), amountCents: 2500, paidOn: "2026-10-01", method: "cash" };
    const first = await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/payments`, payment);
    const again = await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/payments`, payment);
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json()).toMatchObject({ paidCents: 2500, payments: [{ id: payment.paymentId, amountCents: 2500 }] });
    const changed = await app.asOperator("POST", `/api/admin/cafes/${app.owner.cafeId}/payments`, { ...payment, amountCents: 3000 });
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ code: "CONFLICT" });
    // Another café never sees, nor collides silently with, this café's payment.
    const other = await signUp(app.app);
    expect((await app.asOperator("POST", `/api/admin/cafes/${other.cafeId}/payments`, payment)).statusCode).toBe(409);
    expect((await auditActions(app.owner.cafeId)).filter((action) => action === "cafe.payment_recorded")).toHaveLength(1);
  });

  it("stops a suspended café enrolling customers while its counter still syncs, and tells its owner", async () => {
    const app = await adminApp();
    const card = await issueCard(app.owner.cafeId);
    const join = await app.asOwner("GET", "/api/cafe/join");
    const code = /\/join\/([0-9a-f]{32})$/.exec(join.json<{ joinUrl: string }>().joinUrl)?.[1] ?? "missing";
    await app.asOperator("PATCH", `/api/admin/cafes/${app.owner.cafeId}`, { plan: "suspended" });

    const page = await app.app.inject({ method: "GET", url: `/join/${code}?lang=en` });
    expect(page.statusCode).toBe(403);
    // The page names the café, so the customer knows which one to ask.
    expect(page.body).toMatch(/<h1>⁨[^⁩]+⁩ is not taking new members right now\./);
    const signup = await app.app.inject({ method: "POST", url: `/join/${code}`, ...formBody({ name: "رانيا", phone: "70 123 456", privacy: "yes", lang: "ar" }) });
    expect(signup.statusCode).toBe(403);
    expect(signup.body).toContain("لا يستقبل أعضاء جدداً حالياً.");
    expect((await context.admin.query("SELECT 1 FROM app.cards WHERE cafe_id = $1", [app.owner.cafeId])).rowCount).toBe(1);
    // The counter still records and syncs visits of existing cards.
    expect(await stamp(app, card.qr)).toBe("OK");
    expect((await app.asOwner("GET", "/api/cafe")).json()).toMatchObject({ cafe: { plan: "suspended" } });

    await app.asOperator("PATCH", `/api/admin/cafes/${app.owner.cafeId}`, { plan: "active" });
    expect((await app.app.inject({ method: "GET", url: `/join/${code}?lang=en` })).statusCode).toBe(200);
  });
});

/** A plain PNG logo, base64 as the dashboard sends it. */
const pngLogo = async (width = 300, height = 120, red = 180) =>
  (await sharp({ create: { width, height, channels: 4, background: { r: red, g: 40, b: 40, alpha: 1 } } }).png().toBuffer()).toString("base64");
/**
 * A "From picture" picture whose silhouette no other one has: white with a dark 40-pixel square at (spot, spot), inside
 * the circle it is cut into (every one-colour picture is the same full circle).
 */
const pngPicture = async (spot: number) =>
  (
    await sharp({ create: { width: 200, height: 200, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } })
      .composite([{ input: { create: { width: 40, height: 40, channels: 4, background: { r: 20, g: 20, b: 20, alpha: 1 } } }, left: spot, top: spot }])
      .png()
      .toBuffer()
  ).toString("base64");

describe("a café's name, card colours and logo", () => {
  it("are renamed and recoloured by the operator, lowercased, in the café's audit log, refusing colours that do not stand out", async () => {
    const app = await adminApp();
    const url = `/api/admin/cafes/${app.owner.cafeId}`;
    const listed = (await app.asOperator("GET", "/api/admin/cafes")).json<{ cafes: { id: string }[] }>().cafes.find((cafe) => cafe.id === app.owner.cafeId);
    expect(listed).toMatchObject({ cardColors: { background: "#4a2c2a", foreground: "#ffffff", label: "#ebd6be" }, logoHash: null });

    const changed = await app.asOperator("PATCH", url, { name: "  Café Najjar ", cardColors: { background: "#1F5A85", foreground: "#FFFFFF", label: "#E5EFF7" } });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ name: "Café Najjar", plan: "pilot", cardColors: { background: "#1f5a85", foreground: "#ffffff", label: "#e5eff7" } });
    // The owner's dashboard reads the same.
    expect((await app.asOwner("GET", "/api/cafe")).json()).toMatchObject({ cafe: { name: "Café Najjar", cardColors: { background: "#1f5a85" }, logoHash: null } });

    const dim = await app.asOperator("PATCH", url, { cardColors: { background: "#ffffff", foreground: "#777777", label: "#000000" } });
    expect(dim.statusCode).toBe(400);
    expect(dim.json<{ details: { path: string }[] }>().details.map((detail) => detail.path)).toEqual(["cardColors.foreground"]);
    expect((await app.asOperator("PATCH", url, { cardColors: { background: "blue", foreground: "#ffffff", label: "#ffffff" } })).statusCode).toBe(400);
    expect((await app.asOperator("PATCH", url, { name: "" })).statusCode).toBe(400);
    expect((await app.asOperator("PATCH", url, {})).statusCode).toBe(400);
    // The same values again change nothing and write no entry.
    await app.asOperator("PATCH", url, { name: "Café Najjar", cardColors: { background: "#1f5a85", foreground: "#ffffff", label: "#e5eff7" } });

    const operatorId = (await app.asOperator("GET", "/api/admin/session")).json<{ operator: { id: string } }>().operator.id;
    const { rows } = await context.admin.query<{ actor_type: string; actor_id: string; changes: unknown }>(
      "SELECT actor_type, actor_id, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'cafe.updated' AND actor_type = 'operator' ORDER BY id",
      [app.owner.cafeId],
    );
    expect(rows).toEqual([
      { actor_type: "operator", actor_id: operatorId, changes: { name: "Café Najjar", cardColors: { background: "#1f5a85", foreground: "#ffffff", label: "#e5eff7" } } },
    ]);
  });

  it("get a stamp shape from the operator or the owner, in the café's audit log, refusing any shape not offered", async () => {
    const app = await adminApp();
    const url = `/api/admin/cafes/${app.owner.cafeId}`;
    const listed = (await app.asOperator("GET", "/api/admin/cafes")).json<{ cafes: { id: string }[] }>().cafes.find((cafe) => cafe.id === app.owner.cafeId);
    expect(listed).toMatchObject({ stampShape: "circle" });

    const byOperator = await app.asOperator("PATCH", url, { stampShape: "cup" });
    expect(byOperator.statusCode).toBe(200);
    expect(byOperator.json()).toMatchObject({ stampShape: "cup" });
    expect((await app.asOwner("GET", "/api/cafe")).json()).toMatchObject({ cafe: { stampShape: "cup" } });

    const byOwner = await app.asOwner("PUT", "/api/cafe/stamp-shape", { stampShape: "bean" });
    expect(byOwner.statusCode).toBe(200);
    expect(byOwner.json()).toMatchObject({ cafe: { stampShape: "bean" } });
    // The same shape again changes nothing and writes no entry.
    expect((await app.asOwner("PUT", "/api/cafe/stamp-shape", { stampShape: "bean" })).statusCode).toBe(200);
    await app.asOperator("PATCH", url, { stampShape: "bean" });

    for (const refused of [app.asOwner("PUT", "/api/cafe/stamp-shape", { stampShape: "star" }), app.asOwner("PUT", "/api/cafe/stamp-shape", {}), app.asOperator("PATCH", url, { stampShape: "star" })]) {
      const response = await refused;
      expect(response.statusCode).toBe(400);
      expect(response.json<{ details: { path: string; issue: string }[] }>().details).toEqual([{ path: "stampShape", issue: "Pick one of the stamp shapes." }]);
    }

    const { rows } = await context.admin.query<{ actor_type: string; changes: unknown }>(
      "SELECT actor_type, changes FROM app.audit_log WHERE cafe_id = $1 AND action = 'cafe.updated' ORDER BY id",
      [app.owner.cafeId],
    );
    expect(rows).toEqual([
      { actor_type: "operator", changes: { stampShape: "cup" } },
      { actor_type: "owner", changes: { stampShape: "bean" } },
    ]);
  });

  it("get \"From logo\" stamps only with a logo, drawn from its silhouette, and go back to the circle when it is removed", async () => {
    const app = await adminApp();
    const url = `/api/admin/cafes/${app.owner.cafeId}`;
    for (const refused of [app.asOwner("PUT", "/api/cafe/stamp-shape", { stampShape: "logo" }), app.asOperator("PATCH", url, { stampShape: "logo" })]) {
      const response = await refused;
      expect(response.statusCode).toBe(400);
      expect(response.json<{ details: { path: string; issue: string }[] }>().details).toEqual([{ path: "stampShape", issue: "Upload the logo first: these stamps are made from it." }]);
    }
    expect((await app.asOwner("GET", "/api/cafe")).json()).toMatchObject({ cafe: { stampShape: "circle" } });

    // An image of its own: the file's tests share a database, and logos are found by their hash whatever the café.
    const uploaded = (await app.asOwner("PUT", "/api/cafe/logo", { image: await pngLogo(240, 240, 120) })).json<{ cafe: { logoHash: string; stampMaskHash: string } }>().cafe;
    // The silhouette is addressed by its own hash, so a re-cut is a new address no cache holds.
    const hash = uploaded.stampMaskHash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const picked = await app.asOwner("PUT", "/api/cafe/stamp-shape", { stampShape: "logo" });
    expect(picked.statusCode).toBe(200);
    expect(picked.json()).toMatchObject({ cafe: { stampShape: "logo" } });
    // The silhouette on both addresses (the web card's and the dashboard's masks), and stamp pictures drawn from it.
    for (const address of [`/logos/${hash}-stamp.png`, `/api/logos/${hash}-stamp.png`]) {
      const served = await app.app.inject({ method: "GET", url: address });
      expect(served.statusCode, address).toBe(200);
      expect(served.headers["content-type"]).toBe("image/png");
      expect(createHash("sha256").update(served.rawPayload).digest("hex")).toBe(hash);
    }
    const picture = await app.app.inject({ method: "GET", url: `/stamps/v3/logo.${hash}-4a2c2a-ffffff-1-2.png` });
    expect(picture.statusCode).toBe(200);
    expect(picture.headers["content-type"]).toBe("image/png");
    // Addresses issued before silhouettes had their own hash named the logo's: they still find its silhouette.
    for (const address of [`/logos/${uploaded.logoHash}-stamp.png`, `/stamps/v3/logo.${uploaded.logoHash}-4a2c2a-ffffff-1-2.png`]) {
      expect((await app.app.inject({ method: "GET", url: address })).statusCode, address).toBe(200);
    }
    // No other logo's silhouette or stamps.
    expect((await app.app.inject({ method: "GET", url: `/logos/${"ab".repeat(32)}-stamp.png` })).statusCode).toBe(404);
    expect((await app.app.inject({ method: "GET", url: `/stamps/v3/logo.${"ab".repeat(32)}-4a2c2a-ffffff-1-2.png` })).statusCode).toBe(404);

    // Removing the logo goes back to the circle, whoever removes it.
    const removed = await app.asOperator("DELETE", `${url}/logo`);
    expect(removed.json()).toMatchObject({ logoHash: null, stampMaskHash: null, stampShape: "circle" });
    expect((await app.app.inject({ method: "GET", url: `/logos/${hash}-stamp.png` })).statusCode).toBe(404);
  });

  it("get their logo's silhouette cut again at start-up when it is missing or cut the older way, which updates a \"From logo\" café's passes", async () => {
    const app = await adminApp();
    // An image of its own (the file's tests share a database).
    await app.asOwner("PUT", "/api/cafe/logo", { image: await pngLogo(260, 260, 60) });
    await app.asOwner("PUT", "/api/cafe/stamp-shape", { stampShape: "logo" });
    const row = async () =>
      (
        await context.admin.query<{ stamp_mask_hash: Buffer | null; stamp_mask_version: number | null }>(
          "SELECT stamp_mask_hash, stamp_mask_version FROM app.cafe_logos WHERE cafe_id = $1",
          [app.owner.cafeId],
        )
      ).rows[0];
    const current = await row();
    expect(current?.stamp_mask_version).toBe(STAMP_MASK_VERSION);
    // A silhouette from the older cut (0037), with no hash or version.
    await context.admin.query("UPDATE app.cafe_logos SET stamp_mask_hash = NULL, stamp_mask_version = NULL WHERE cafe_id = $1", [app.owner.cafeId]);
    const log = { error: () => undefined } as unknown as Parameters<typeof recutStampMasks>[1];
    expect(await recutStampMasks(context.testDb.app.db, log)).toBeGreaterThanOrEqual(1);
    // Cut again from the stored square, with its own hash, and still on "From logo".
    const recut = await row();
    expect(recut?.stamp_mask_version).toBe(STAMP_MASK_VERSION);
    // A logo is cut as it was (only pictures' cut changed), so its silhouette and its address are the same.
    expect(recut?.stamp_mask_hash).toEqual(current?.stamp_mask_hash);
    expect((await app.asOwner("GET", "/api/cafe")).json()).toMatchObject({ cafe: { stampShape: "logo", stampMaskHash: recut?.stamp_mask_hash?.toString("hex") } });
    // Nothing left to cut: a second run leaves this café alone.
    const before = await row();
    await recutStampMasks(context.testDb.app.db, log);
    expect(await row()).toEqual(before);
  });

  it("get \"From picture\" stamps from a picture of their own, never their logo, picked by its upload and back to the circle when it is removed", async () => {
    const app = await adminApp();
    const url = `/api/admin/cafes/${app.owner.cafeId}`;
    const details = (response: LightMyRequestResponse) => response.json<{ details: { path: string; issue: string }[] }>().details;
    for (const refused of [app.asOwner("PUT", "/api/cafe/stamp-shape", { stampShape: "picture" }), app.asOperator("PATCH", url, { stampShape: "picture" })]) {
      const response = await refused;
      expect(response.statusCode).toBe(400);
      expect(details(response)).toEqual([{ path: "stampShape", issue: "Upload a picture first: these stamps are made from it." }]);
    }
    for (const image of [Buffer.from("not an image").toString("base64"), "", undefined]) {
      const notAnImage = await app.asOwner("PUT", "/api/cafe/picture", { image });
      expect(notAnImage.statusCode).toBe(400);
      expect(details(notAnImage)).toEqual([{ path: "image", issue: "Upload the picture as a PNG or JPEG image." }]);
    }

    // Images of their own (the file's tests share a database, and silhouettes are found by their hash whatever the café).
    const uploaded = await app.asOwner("PUT", "/api/cafe/picture", { image: await pngPicture(60) });
    expect(uploaded.statusCode).toBe(200);
    const cafe = uploaded.json<{ cafe: { pictureMaskHash: string } }>().cafe;
    // Picked by the upload, and never the card's logo.
    expect(cafe).toMatchObject({ stampShape: "picture", logoHash: null, stampMaskHash: null });
    const hash = cafe.pictureMaskHash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    for (const address of [`/logos/${hash}-stamp.png`, `/api/logos/${hash}-stamp.png`]) {
      const served = await app.app.inject({ method: "GET", url: address });
      expect(served.statusCode, address).toBe(200);
      expect(createHash("sha256").update(served.rawPayload).digest("hex")).toBe(hash);
    }
    // Its stamp pictures share the silhouettes' address; none is named after the shape alone.
    expect((await app.app.inject({ method: "GET", url: `/stamps/v3/logo.${hash}-4a2c2a-ffffff-1-2.png` })).statusCode).toBe(200);
    expect((await app.app.inject({ method: "GET", url: "/stamps/v3/picture-4a2c2a-ffffff-1-2.png" })).statusCode).toBe(404);
    expect((await app.app.inject({ method: "GET", url: `/logos/${hash}.png` })).statusCode).toBe(404);

    // A logo's upload and removal leave the picture, and the stamps drawn from it, alone (a logo image of its own).
    const logo = (await app.asOwner("PUT", "/api/cafe/logo", { image: await pngLogo(310, 130, 15) })).json<{ cafe: { logoHash: string } }>().cafe.logoHash;
    expect((await app.asOwner("GET", "/api/cafe")).json()).toMatchObject({ cafe: { logoHash: logo, stampShape: "picture", pictureMaskHash: hash } });
    await app.asOwner("DELETE", "/api/cafe/logo");
    expect((await app.asOwner("GET", "/api/cafe")).json()).toMatchObject({ cafe: { logoHash: null, stampShape: "picture", pictureMaskHash: hash } });

    // Another shape, then the operator's replacement: a new silhouette, picked again.
    await app.asOwner("PUT", "/api/cafe/stamp-shape", { stampShape: "cup" });
    const replaced = await app.asOperator("PUT", `${url}/picture`, { image: await pngPicture(80) });
    expect(replaced.statusCode).toBe(200);
    const next = replaced.json<{ pictureMaskHash: string }>().pictureMaskHash;
    expect(next).not.toBe(hash);
    expect(replaced.json()).toMatchObject({ stampShape: "picture", logoHash: null });
    expect((await app.app.inject({ method: "GET", url: `/logos/${hash}-stamp.png` })).statusCode).toBe(404);

    // Removing it goes back to the circle, whoever removes it; picking it again is refused.
    const removed = await app.asOwner("DELETE", "/api/cafe/picture");
    expect(removed.json()).toMatchObject({ cafe: { stampShape: "circle", pictureMaskHash: null } });
    expect((await app.app.inject({ method: "GET", url: `/logos/${next}-stamp.png` })).statusCode).toBe(404);
    expect((await app.asOperator("PATCH", url, { stampShape: "picture" })).statusCode).toBe(400);
    // Removed already: nothing to remove or audit.
    expect((await app.asOperator("DELETE", `${url}/picture`)).json()).toMatchObject({ stampShape: "circle", pictureMaskHash: null });

    const { rows } = await context.admin.query<{ actor_type: string; action: string; changes: unknown }>(
      "SELECT actor_type, action, changes FROM app.audit_log WHERE cafe_id = $1 AND action LIKE 'cafe.picture_%' ORDER BY id",
      [app.owner.cafeId],
    );
    expect(rows).toEqual([
      { actor_type: "owner", action: "cafe.picture_set", changes: { stampMaskHash: hash, stampShape: "picture" } },
      { actor_type: "operator", action: "cafe.picture_set", changes: { stampMaskHash: next, stampShape: "picture" } },
      { actor_type: "owner", action: "cafe.picture_removed", changes: { stampMaskHash: next } },
    ]);
  });

  it("get their picture's silhouette cut again at start-up as a ringed circle when it was cut the older way, still drawing their stamps", async () => {
    const app = await adminApp();
    // An image of its own (the file's tests share a database).
    await app.asOwner("PUT", "/api/cafe/picture", { image: await pngPicture(100) });
    const row = async () =>
      (await context.admin.query<{ stamp_mask_hash: Buffer; stamp_mask_version: number }>("SELECT stamp_mask_hash, stamp_mask_version FROM app.cafe_pictures WHERE cafe_id = $1", [app.owner.cafeId]))
        .rows[0];
    const circle = await row();
    // A silhouette from the older (square) cut: another hash, version 2.
    await context.admin.query("UPDATE app.cafe_pictures SET stamp_mask_hash = $2, stamp_mask_version = 2 WHERE cafe_id = $1", [app.owner.cafeId, randomBytes(32)]);
    const log = { error: () => undefined } as unknown as Parameters<typeof recutStampMasks>[1];
    expect(await recutStampMasks(context.testDb.app.db, log)).toBeGreaterThanOrEqual(1);
    const recut = await row();
    expect(recut?.stamp_mask_version).toBe(STAMP_MASK_VERSION);
    // Cut again from its stored square into the circle an upload cuts now.
    expect(recut?.stamp_mask_hash).toEqual(circle?.stamp_mask_hash);
    expect((await app.asOwner("GET", "/api/cafe")).json()).toMatchObject({ cafe: { stampShape: "picture", pictureMaskHash: recut?.stamp_mask_hash.toString("hex") } });
  });

  it("get a logo from the operator or the owner, served by its hash on both addresses until the change after the one that replaced or removed it", async () => {
    const app = await adminApp();
    const set = await app.asOperator("PUT", `/api/admin/cafes/${app.owner.cafeId}/logo`, { image: await pngLogo() });
    expect(set.statusCode).toBe(200);
    const first = set.json<{ logoHash: string }>().logoHash;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    const served = await app.app.inject({ method: "GET", url: `/logos/${first}.png` });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("image/png");
    expect(served.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(createHash("sha256").update(served.rawPayload).digest("hex")).toBe(first);
    const forDashboard = await app.app.inject({ method: "GET", url: `/api/logos/${first}.png` });
    expect(forDashboard.statusCode).toBe(200);
    expect(forDashboard.rawPayload).toEqual(served.rawPayload);

    // The owner replaces it: the old address still serves the old image (Google's class and open web cards show it
    // until their update arrives), until the next change.
    const replaced = await app.asOwner("PUT", "/api/cafe/logo", { image: await pngLogo(200, 200, 90) });
    expect(replaced.statusCode).toBe(200);
    const second = replaced.json<{ cafe: { logoHash: string } }>().cafe.logoHash;
    expect(second).not.toBe(first);
    const previous = await app.app.inject({ method: "GET", url: `/logos/${first}.png` });
    expect(previous.statusCode).toBe(200);
    expect(previous.rawPayload).toEqual(served.rawPayload);
    const current = await app.app.inject({ method: "GET", url: `/logos/${second}.png` });
    expect(current.statusCode).toBe(200);
    expect(createHash("sha256").update(current.rawPayload).digest("hex")).toBe(second);
    expect((await app.app.inject({ method: "GET", url: "/logos/not-a-hash.png" })).statusCode).toBe(404);

    const notImage = await app.asOwner("PUT", "/api/cafe/logo", { image: Buffer.from("not an image").toString("base64") });
    expect(notImage.statusCode).toBe(400);
    expect(notImage.json<{ details: { path: string; issue: string }[] }>().details).toEqual([{ path: "image", issue: "Upload the logo as a PNG or JPEG image." }]);
    // A 1.9 MB upload fits the route's raised body limit (the default 1 MB would refuse it) and is refused only as not an image.
    const large = await app.asOwner("PUT", "/api/cafe/logo", { image: Buffer.alloc(1_900_000, 1).toString("base64") });
    expect(large.json<{ details: { path: string; issue: string }[] }>().details).toEqual([{ path: "image", issue: "Upload the logo as a PNG or JPEG image." }]);

    const removed = await app.asOperator("DELETE", `/api/admin/cafes/${app.owner.cafeId}/logo`);
    expect(removed.json()).toMatchObject({ logoHash: null });
    // The removed logo is the previous one now; the one before it is gone.
    expect((await app.app.inject({ method: "GET", url: `/logos/${second}.png` })).statusCode).toBe(200);
    expect((await app.app.inject({ method: "GET", url: `/logos/${first}.png` })).statusCode).toBe(404);
    // Removing it again changes nothing.
    expect((await app.asOwner("DELETE", "/api/cafe/logo")).json()).toMatchObject({ cafe: { logoHash: null } });

    const { rows } = await context.admin.query<{ action: string; actor_type: string; changes: unknown }>(
      "SELECT action, actor_type, changes FROM app.audit_log WHERE cafe_id = $1 AND action LIKE 'cafe.logo_%' ORDER BY id",
      [app.owner.cafeId],
    );
    expect(rows).toEqual([
      { action: "cafe.logo_set", actor_type: "operator", changes: { hash: first } },
      { action: "cafe.logo_set", actor_type: "owner", changes: { hash: second } },
      { action: "cafe.logo_removed", actor_type: "operator", changes: { hash: second } },
    ]);
  });
});
