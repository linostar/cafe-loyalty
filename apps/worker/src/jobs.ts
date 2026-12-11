import { APPLE_PASS_LAYOUT_VERSION, APPLE_PASS_UPDATE_QUEUE, GOOGLE_PASS_LAYOUT_VERSION, GOOGLE_PASS_UPDATE_QUEUE, JOB_STATEMENT_TIMEOUT_MS, MESSAGES_QUEUE, isJobQueueVersionMismatch, startJobQueue, type Database, type Job, type PgBoss } from "@cafe-loyalty/db";
import type { Kysely } from "kysely";
import type { Logger } from "pino";
import type { PassPusher } from "./apns.js";
import { pushPassUpdate } from "./apple-passes.js";
import { trackDelivery } from "./delivery.js";
import { writeGooglePass, type GooglePassSettings } from "./google-passes.js";
import type { GoogleWallet } from "./google-wallet.js";
import { MESSAGES_CRON, sendCafeMessages } from "./messages.js";
import { ANNOUNCE_CRON, ANNOUNCE_QUEUE, announceCampaigns } from "./offers.js";
import { FEEDBACK_CRON, FEEDBACK_QUEUE, requestFeedback } from "./feedback.js";
import { WIN_BACK_CRON, WIN_BACK_QUEUE, runWinBack } from "./win-back.js";
import type { WorkerTask } from "./worker.js";

/** Removes expired owner sessions, reset links, invites, device tokens, pairing codes and card recovery links. */
export const PURGE_QUEUE = "purge-expired-credentials";
/** Hourly, off the top of the hour. */
const PURGE_CRON = "17 * * * *";

/**
 * Deletes expired credentials in every café. The one job that is not a café's own: the function it calls runs as
 * the owner role and sees only expired rows, so it cannot reach anything else (migration 0007).
 */
export async function purgeExpiredCredentials(boss: PgBoss, logger: Logger): Promise<Record<string, number>> {
  const { rows } = await boss.getDb().executeSql("SELECT table_name, deleted FROM app.purge_expired_credentials()");
  const deleted = Object.fromEntries((rows as { table_name: string; deleted: string }[]).map((row) => [row.table_name, Number(row.deleted)]));
  logger.info({ deleted }, "expired credentials purged");
  return deleted;
}

/** Queues again the wallet passes whose latest change no successful update delivered. */
export const RESEND_QUEUE = "resend-undelivered-passes";
/** Every 15 minutes, off the purge's minute. */
const RESEND_CRON = "4,19,34,49 * * * *";
/** Passes of each wallet queued per run, oldest change first. ponytail: a fixed batch; the next run takes the rest. */
const RESEND_BATCH = 500;

const PASS_QUEUES = { apple: APPLE_PASS_UPDATE_QUEUE, google: GOOGLE_PASS_UPDATE_QUEUE } as const;

/**
 * Queues an update for each pass whose latest change was never delivered (AC 13): its job ran out of retries, or the
 * change was made while the server had no job queue, or by an older release that does not queue that wallet. A pass
 * whose update is still waiting or retrying is skipped (one waiting job per pass, its singletonKey). Like the purge,
 * not a café's own job: the function runs as the owner role and returns ids only (migration 0009); each update job
 * then runs inside withCafe for its pass's café. First, passes on an older layout than this release's are marked
 * changed and moved onto this release's layouts (mark_outdated_passes, migrations 0025 and 0027), so they are among
 * them; an older release's worker moves them only onto its own.
 */
export async function resendUndeliveredPasses(boss: PgBoss, logger: Logger): Promise<{ found: number; queued: number }> {
  // A failed marking is logged at once and never holds up the resend below; the job fails once the resend is done, so
  // pg-boss records it, and the passes stay on their layout until a later run marks them.
  let marking: { failed: false } | { failed: true; error: unknown } = { failed: false };
  try {
    // This release's own layouts, so a worker never records a layout it does not build (migration 0027).
    const marked = await boss
      .getDb()
      .executeSql("SELECT app.mark_outdated_passes($1, $2, $3) AS marked", [RESEND_BATCH, APPLE_PASS_LAYOUT_VERSION, GOOGLE_PASS_LAYOUT_VERSION]);
    const outdated = (marked.rows[0] as { marked: number } | undefined)?.marked ?? 0;
    if (outdated > 0) {
      logger.info({ outdated }, "passes on an older layout marked changed");
    }
  } catch (error) {
    logger.error({ err: error }, "passes on an older layout could not be marked; undelivered passes are queued anyway");
    marking = { failed: true, error };
  }
  const { rows } = await boss.getDb().executeSql("SELECT wallet, cafe_id, pass_id FROM app.undelivered_passes($1)", [RESEND_BATCH]);
  let queued = 0;
  for (const row of rows as { wallet: keyof typeof PASS_QUEUES; cafe_id: string; pass_id: string }[]) {
    const id = await boss.send(PASS_QUEUES[row.wallet], { cafeId: row.cafe_id, passId: row.pass_id }, { singletonKey: row.pass_id });
    if (id !== null) {
      queued += 1;
    }
  }
  logger.info({ found: rows.length, queued }, "undelivered passes queued again");
  if (marking.failed) {
    throw new Error("Passes on an older layout could not be marked; the undelivered ones were queued.", { cause: marking.error });
  }
  return { found: rows.length, queued };
}

export interface JobDependencies {
  /** The app's database, for the café jobs (withCafe with the café id from the job). */
  db: Kysely<Database>;
  /** APNs, or undefined when Apple Wallet is not configured: this worker then leaves pass updates queued. */
  pusher: PassPusher | undefined;
  /** Google Wallet and what building its objects takes, or undefined (Google pass updates then stay queued). */
  google: { wallet: GoogleWallet; settings: GooglePassSettings } | undefined;
}

/**
 * A job handler that logs under the job's queue, id and café (when its data names one), and logs its failure:
 * pg-boss records failures and retries, but reports them nowhere else.
 */
function logged(queue: string, logger: Logger, run: (job: Job, log: Logger) => Promise<object>) {
  return async ([job]: Job[]) => {
    if (job === undefined) {
      return {};
    }
    const cafeId = (job.data as { cafeId?: unknown } | null)?.cafeId;
    const log = logger.child({ job: queue, jobId: job.id, ...(typeof cafeId === "string" ? { cafeId } : {}) });
    try {
      // The result becomes the job's output.
      return await run(job, log);
    } catch (error) {
      log.error({ err: error }, "job failed");
      throw error;
    }
  };
}

/**
 * Runs the job queue: the hourly purge, the sweep of undelivered passes every 15 minutes, the campaign announcements
 * every 5 minutes, the hourly win-back run, the owner messages (at once, from the server's job, and every 5 minutes), the feedback requests every 15 minutes and, with APNs and Google
 * Wallet, each one's pass updates (without them, those wait, queued, for a worker that has them), recording each
 * update's outcome on its pass (trackDelivery). Stopping waits for running jobs at most what is left of `shutdownTimeoutMs` after the longest
 * statement on each of the two pools (pg-boss's and the app's, both closed after it), so the worker stops in time.
 * On a pg-boss schema of another version (this release rolled back past a pg-boss upgrade, or ahead of the
 * migrations), the worker runs without the queue, as the server does, rather than exit: jobs wait, queued, for a
 * worker of the matching release, and a rollback past the upgrade still runs (README, Job queue).
 */
export function jobQueueTask(boss: PgBoss, logger: Logger, shutdownTimeoutMs: number, dependencies: JobDependencies): WorkerTask {
  let running = false;
  return {
    name: "job-queue",
    async start() {
      try {
        await startJobQueue(boss);
      } catch (error) {
        if (!isJobQueueVersionMismatch(error)) {
          throw error;
        }
        logger.error({ err: error }, "the job queue's schema is another pg-boss version: the worker runs without it, and jobs wait for a worker of the matching release");
        return;
      }
      running = true;
      await boss.createQueue(PURGE_QUEUE);
      await boss.schedule(PURGE_QUEUE, PURGE_CRON);
      await boss.work(
        PURGE_QUEUE,
        logged(PURGE_QUEUE, logger, (_job, log) => purgeExpiredCredentials(boss, log)),
      );
      await boss.createQueue(RESEND_QUEUE);
      await boss.schedule(RESEND_QUEUE, RESEND_CRON);
      await boss.work(
        RESEND_QUEUE,
        logged(RESEND_QUEUE, logger, (_job, log) => resendUndeliveredPasses(boss, log)),
      );
      const { db, pusher, google } = dependencies;
      await boss.createQueue(ANNOUNCE_QUEUE);
      await boss.schedule(ANNOUNCE_QUEUE, ANNOUNCE_CRON);
      await boss.work(
        ANNOUNCE_QUEUE,
        logged(ANNOUNCE_QUEUE, logger, (_job, log) => announceCampaigns(boss, db, log)),
      );
      await boss.createQueue(WIN_BACK_QUEUE);
      await boss.schedule(WIN_BACK_QUEUE, WIN_BACK_CRON);
      await boss.work(
        WIN_BACK_QUEUE,
        logged(WIN_BACK_QUEUE, logger, (_job, log) => runWinBack(boss, db, log)),
      );
      // Created by startJobQueue above, with the queues the server sends to.
      await boss.schedule(MESSAGES_QUEUE, MESSAGES_CRON);
      await boss.work(
        MESSAGES_QUEUE,
        logged(MESSAGES_QUEUE, logger, (job, log) => {
          // The server's job names its café and sends only that one; the schedule's has no data and sends every café.
          const cafeId = (job.data as { cafeId?: unknown } | null)?.cafeId;
          return sendCafeMessages(boss, db, log, typeof cafeId === "string" ? cafeId : undefined);
        }),
      );
      await boss.createQueue(FEEDBACK_QUEUE);
      await boss.schedule(FEEDBACK_QUEUE, FEEDBACK_CRON);
      await boss.work(
        FEEDBACK_QUEUE,
        logged(FEEDBACK_QUEUE, logger, (_job, log) => requestFeedback(boss, db, log)),
      );
      if (pusher !== undefined) {
        await boss.work(
          APPLE_PASS_UPDATE_QUEUE,
          logged(APPLE_PASS_UPDATE_QUEUE, logger, (job, log) => trackDelivery(db, "apple_passes", job.data, log, (pass) => pushPassUpdate(db, pusher, log, pass))),
        );
      }
      if (google !== undefined) {
        await boss.work(
          GOOGLE_PASS_UPDATE_QUEUE,
          logged(GOOGLE_PASS_UPDATE_QUEUE, logger, (job, log) =>
            trackDelivery(db, "google_passes", job.data, log, (pass) => writeGooglePass(db, google.wallet, google.settings, log, pass)),
          ),
        );
      }
    },
    async stop() {
      if (running) {
        await boss.stop({ graceful: true, timeout: Math.max(0, shutdownTimeoutMs - 2 * JOB_STATEMENT_TIMEOUT_MS - 1_000) });
      }
      dependencies.pusher?.close();
    },
  };
}
