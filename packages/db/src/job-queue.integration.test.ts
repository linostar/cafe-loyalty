import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJobQueue, isJobQueueVersionMismatch, startJobQueue } from "./job-queue.js";
import { createTestDatabase, type TestDatabase } from "./testing/test-database.js";

let db: TestDatabase;
let admin: pg.Client;

beforeAll(async () => {
  db = await createTestDatabase();
  admin = new pg.Client({ connectionString: db.adminUrl });
  await admin.connect();
});

afterAll(async () => {
  await admin.end();
  await db.cleanup();
});

const quiet = { error: () => undefined, warn: () => undefined };

/** Why a send-only job queue fails to start against `connectionString`. */
async function startFailure(connectionString: string): Promise<unknown> {
  const boss = createJobQueue(connectionString, quiet, { applicationName: "db-test", maxConnections: 1, sendOnly: true });
  try {
    await startJobQueue(boss);
    return undefined;
  } catch (error) {
    return error;
  } finally {
    await boss.stop({ graceful: false }).catch(() => undefined);
  }
}

describe("startJobQueue", () => {
  it("refuses an older pg-boss schema, which the server runs without, runs on a newer one, and tells the refusal from any other failure", async () => {
    // A schema older than this release's (49, migration 0050), as before a later migration ran: refused (pg-boss, from
    // 12.41, refuses only an older schema). Then a newer one, as after a later release's upgrade with this release rolled
    // back: pg-boss (from 12.41) runs on it (with a warning), so the job queue keeps working. Then back to this release's.
    await admin.query("UPDATE pgboss.version SET version = '48'");
    try {
      expect(isJobQueueVersionMismatch(await startFailure(db.appUrl))).toBe(true);
      await admin.query("UPDATE pgboss.version SET version = '50'");
      expect(await startFailure(db.appUrl)).toBeUndefined();
    } finally {
      await admin.query("UPDATE pgboss.version SET version = '49'");
    }
    // A database that does not exist (CI's server trusts any password, so a wrong one would still connect).
    const unreachable = new URL(db.appUrl);
    unreachable.pathname = "/no_such_database";
    const other = await startFailure(unreachable.toString());
    expect(other).toBeInstanceOf(Error);
    expect(isJobQueueVersionMismatch(other)).toBe(false);
    expect(await startFailure(db.appUrl)).toBeUndefined();
  });
});
