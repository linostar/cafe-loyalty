import { createDatabase, keyringSchema } from "@cafe-loyalty/db";
import { formatStartupFailure, loadEnv, redactLogObject } from "@cafe-loyalty/shared";
import { z } from "zod";
import { encryptCardEmails } from "./card-emails.js";

// Encrypts the recovery emails that have no ciphertext yet, as the server does at start-up (card-emails.ts): for a
// database restored from a backup made before emails were encrypted, when the server is not started on it first.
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
  // The cafés whose run failed, as logged: the command then ends with an error, to be run again.
  const failures: string[] = [];
  const encrypted = await encryptCardEmails(
    database.db,
    { phoneEncryption: { keys: env.PHONE_ENCRYPTION_KEYS } },
    {
      error: (fields, msg) => {
        failures.push(msg);
        process.stderr.write(line("error", msg, fields));
      },
    },
  );
  // A count only: never an address.
  process.stdout.write(`Recovery emails encrypted: ${String(encrypted)}.\n`);
  exitCode = failures.length > 0 ? 1 : 0;
} catch (error) {
  process.stderr.write(line("fatal", "encrypting the recovery emails failed", { err: error }));
  exitCode = 1;
} finally {
  await database.close();
}
process.exit(exitCode);
