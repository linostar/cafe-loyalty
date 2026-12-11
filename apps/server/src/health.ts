import { APPLE_PASS_UPDATE_QUEUE, type Database, type PgBoss } from "@cafe-loyalty/db";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely } from "kysely";

export interface ReadinessOptions {
  db: Kysely<Database>;
  /** Undefined when the server runs without its job queue (main.ts: the queue's schema is another version). */
  jobs: PgBoss | undefined;
}

type Check = "ok" | "failed";
interface Readiness {
  ready: boolean;
  database: Check;
  jobQueue: Check | "off";
}

/** One answer serves every caller for this long after its check ended, so requests from outside cost at most one check a second. */
const READINESS_TTL_MS = 1_000;

/**
 * GET /health/ready (AC 44), which the deploy waits for: 200 when the database answers and the job queue reaches its
 * tables, 503 otherwise. A server running without its queue on purpose (a release rolled back past a pg-boss upgrade)
 * is ready, with the queue reported off, so that rollback can finish. The public domain forwards it too (the release's
 * smoke test reads it from outside), so the checks are shared: however many ask, the database gets one query and the
 * queue one lookup per second, and callers never wait on a pool connection each.
 */
export function registerReadiness(app: FastifyInstance, options: ReadinessOptions): void {
  const { db, jobs } = options;
  let latest: { at: number; result: Readiness } | undefined;
  let pending: Promise<Readiness> | undefined;

  async function probe(log: FastifyInstance["log"]): Promise<Readiness> {
    try {
      const database = await check(log, "database", () => sql`SELECT 1`.execute(db));
      const jobQueue = jobs === undefined ? "off" : await check(log, "job queue", () => jobs.getQueue(APPLE_PASS_UPDATE_QUEUE));
      const result: Readiness = { ready: database === "ok" && jobQueue !== "failed", database, jobQueue };
      // The answer's second starts when the check ends, so a check slower than that is never run twice at once.
      latest = { at: Date.now(), result };
      return result;
    } finally {
      // Also after a failure, so a check that threw is run again and never answers for good.
      pending = undefined;
    }
  }

  app.get("/health/ready", { config: { protectedBy: "public" } }, async (request, reply) => {
    const cached = latest !== undefined && Date.now() - latest.at < READINESS_TTL_MS ? latest.result : undefined;
    // One check in flight at most, shared by everyone who asks meanwhile. check() never rejects, so neither does it.
    const { ready, database, jobQueue } = cached ?? (await (pending ??= probe(request.log)));
    return reply
      .code(ready ? 200 : 503)
      .header("cache-control", "no-store")
      .send({ status: ready ? "ready" : "not ready", database, jobQueue });
  });
}

async function check(log: FastifyInstance["log"], name: string, probe: () => Promise<unknown>): Promise<Check> {
  try {
    await probe();
    return "ok";
  } catch (error) {
    log.error({ err: error, check: name }, "readiness check failed");
    return "failed";
  }
}
