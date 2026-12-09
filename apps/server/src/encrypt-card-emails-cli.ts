import { createDatabase, keyringSchema } from "@cafe-loyalty/db";
import { formatStartupFailure, loadEnv, redactLogObject } from "@cafe-loyalty/shared";
import { z } from "zod";
import { emailEncryptionComplete, encryptCardEmails } from "./card-emails.js";

// Encrypts the recovery emails that have no ciphertext yet, as the server does at start-up (card-emails.ts), and says
// what is left: to finish what a start-up pass skipped, for a restored older backup, and to prove that no address is
// without a ciphertext, or encrypted with a key the keyring lacks (exit 0), before a release that no longer reads the
// clear value. Exit 1: run it again, or put the missing key back. The proof holds only while no server of a release
// from before this one can write (README, Customer cards).
const envSchema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  PHONE_ENCRYPTION_KEYS: keyringSchema,
});

let env: z.output<typeof envSchema>;
try {
  env = loadEnv(envSchema, process.env);
} catch (error) {
  process.stderr.write(`${formatStartupFailure(error, "encrypt-card-emails")}\n`);
  process.exit(2);
}

const line = (level: string, msg: string, fields: Record<string, unknown>) => `${JSON.stringify({ level, service: "encrypt-card-emails", msg, ...redactLogObject(fields) })}\n`;
const database = createDatabase({
  connectionString: env.DATABASE_URL,
  applicationName: "cafe-loyalty-encrypt-card-emails",
  maxConnections: 1,
  connectionTimeoutMs: 10_000,
  statementTimeoutMs: 30_000,
  idleInTransactionTimeoutMs: 30_000,
  idleTimeoutMs: 1_000,
  onPoolError: (error) => {
    process.stderr.write(line("error", "database pool error", { err: error }));
  },
});

let exitCode = 0;
try {
  const result = await encryptCardEmails(
    database.db,
    { phoneEncryption: { keys: env.PHONE_ENCRYPTION_KEYS } },
    {
      error: (fields, msg) => {
        process.stderr.write(line("error", msg, fields));
      },
    },
  );
  // Counts only: never an address. Exit 0 only when no café failed, no address is left and none names a missing key,
  // so a script can trust it.
  process.stdout.write(
    `Recovery emails encrypted: ${String(result.encrypted)}. Cafés that failed: ${String(result.failedCafes)}. Addresses still without a ciphertext: ${String(result.remaining)}. Addresses encrypted with a key that PHONE_ENCRYPTION_KEYS does not list: ${String(result.unreadable)}.\n`,
  );
  exitCode = emailEncryptionComplete(result) ? 0 : 1;
} catch (error) {
  process.stderr.write(line("fatal", "encrypting the recovery emails failed", { err: error }));
  exitCode = 1;
} finally {
  await database.close();
}
process.exit(exitCode);
