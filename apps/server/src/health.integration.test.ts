import { createDatabase, createJobQueue, startJobQueue, type PgBoss } from "@cafe-loyalty/db";
import { createTestDatabase, type TestDatabase } from "@cafe-loyalty/db/testing";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { registerReadiness, type ReadinessOptions } from "./health.js";

let testDb: TestDatabase;
let jobs: PgBoss;
let app: FastifyInstance | undefined;

beforeAll(async () => {
  testDb = await createTestDatabase();
  jobs = createJobQueue(testDb.appUrl, { error: () => undefined, warn: () => undefined }, { applicationName: "health-test", maxConnections: 1, sendOnly: true });
  await startJobQueue(jobs);
});

afterAll(async () => {
  await jobs.stop({ graceful: false });
  await testDb.cleanup();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function ready(options: ReadinessOptions): Promise<{ statusCode: number; body: unknown; cacheControl: unknown }> {
  app = buildApp({ logLevel: "silent" });
  registerReadiness(app, options);
  const response = await app.inject({ method: "GET", url: "/health/ready" });
  return { statusCode: response.statusCode, body: response.json(), cacheControl: response.headers["cache-control"] };
}

describe("GET /health/ready (AC 44)", () => {
  it("is ready when the database answers and the job queue reaches its tables", async () => {
    expect(await ready({ db: testDb.app.db, jobs })).toEqual({
      statusCode: 200,
      body: { status: "ready", database: "ok", jobQueue: "ok" },
      cacheControl: "no-store",
    });
  });

  it("shares one check between callers, so requests from outside cannot load the database", async () => {
    let lookups = 0;
    const counting = {
      getQueue: () => {
        lookups += 1;
        return Promise.resolve(null);
      },
    } as unknown as PgBoss;
    app = buildApp({ logLevel: "silent" });
    registerReadiness(app, { db: testDb.app.db, jobs: counting });
    const built = app;
    const replies = await Promise.all(Array.from({ length: 20 }, () => built.inject({ method: "GET", url: "/health/ready" })));
    expect(replies.map((reply) => reply.statusCode)).toEqual(Array<number>(20).fill(200));
    expect(lookups).toBe(1);
  });

  it("never runs a slow check twice at once, and keeps its answer for a second after it ends", async () => {
    let lookups = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      getQueue: async () => {
        lookups += 1;
        await gate;
        return null;
      },
    } as unknown as PgBoss;
    app = buildApp({ logLevel: "silent" });
    registerReadiness(app, { db: testDb.app.db, jobs: slow });
    const built = app;
    const ask = () => built.inject({ method: "GET", url: "/health/ready" });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = ask();
      await vi.waitFor(() => {
        expect(lookups).toBe(1);
      });
      // More than the answer's lifetime later, the first check still runs: this caller waits for it too.
      vi.setSystemTime(Date.now() + 5_000);
      const second = ask();
      release();
      expect((await Promise.all([first, second])).map((reply) => reply.statusCode)).toEqual([200, 200]);
      expect(lookups).toBe(1);
      // The answer's second starts when the check ended.
      vi.setSystemTime(Date.now() + 900);
      await ask();
      expect(lookups).toBe(1);
      vi.setSystemTime(Date.now() + 200);
      await ask();
      expect(lookups).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is ready with the job queue off when the server runs without it", async () => {
    expect((await ready({ db: testDb.app.db, jobs: undefined })).body).toEqual({ status: "ready", database: "ok", jobQueue: "off" });
  });

  it("is not ready when the database does not answer", async () => {
    const unreachable = createDatabase({
      connectionString: testDb.appUrl.replace(/@[^/]+\//, "@127.0.0.1:9/"),
      applicationName: "health-test",
      maxConnections: 1,
      connectionTimeoutMs: 1_000,
      statementTimeoutMs: 1_000,
      idleInTransactionTimeoutMs: 1_000,
      idleTimeoutMs: 1_000,
      onPoolError: () => undefined,
    });
    try {
      expect(await ready({ db: unreachable.db, jobs })).toMatchObject({ statusCode: 503, body: { status: "not ready", database: "failed", jobQueue: "ok" } });
    } finally {
      await unreachable.close();
    }
  });

  it("is not ready when the job queue cannot reach its tables", async () => {
    // A started queue whose role loses the pgboss schema (the queue is otherwise as the server runs it).
    const admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    try {
      await admin.query("REVOKE USAGE ON SCHEMA pgboss FROM cl_app");
      expect(await ready({ db: testDb.app.db, jobs })).toMatchObject({ statusCode: 503, body: { status: "not ready", database: "ok", jobQueue: "failed" } });
    } finally {
      await admin.query("GRANT USAGE ON SCHEMA pgboss TO cl_app");
      await admin.end();
    }
  });
});
