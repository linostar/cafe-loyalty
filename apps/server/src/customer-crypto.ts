import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { currentKey, type Keyring } from "@cafe-loyalty/db";

// Card QR signing lives in the db package, which the worker shares.
export { signCardQr, verifyCardQr, type Keyring } from "@cafe-loyalty/db";

export interface CustomerSecrets {
  phoneLookupPepper: Buffer;
  phoneEncryption: Keyring;
  cardQr: Keyring;
}

/** HMAC of an E.164 number with the pepper (AC 6); the "phone:" prefix keeps it apart from email lookups. */
export const phoneLookup = (secrets: CustomerSecrets, e164: string): Buffer =>
  createHmac("sha256", secrets.phoneLookupPepper).update(`phone:${e164}`).digest();

/** HMAC of a lower-case recovery email with the pepper. */
export const emailLookup = (secrets: CustomerSecrets, email: string): Buffer =>
  createHmac("sha256", secrets.phoneLookupPepper).update(`email:${email}`).digest();

/**
 * One stored field, encrypted with the customer data keyring (PHONE_ENCRYPTION_KEYS, named for its first use):
 * AES-256-GCM with a random 12-byte IV, stored as IV, 16-byte tag and ciphertext, with the id of the key used. `bound`,
 * when given, is authenticated with it (AAD): the ciphertext then decrypts only with the same text, so one moved to
 * another row does not.
 */
function encryptField(secrets: Pick<CustomerSecrets, "phoneEncryption">, text: string, bound?: string): { keyId: string; ciphertext: Buffer } {
  const { id, key } = currentKey(secrets.phoneEncryption);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (bound !== undefined) {
    cipher.setAAD(Buffer.from(bound, "utf8"));
  }
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return { keyId: id, ciphertext: Buffer.concat([iv, cipher.getAuthTag(), encrypted]) };
}

/** What encryptField encrypted; throws if the key is unknown, the data was altered or cut short, or `bound` is another text. */
function decryptField(secrets: Pick<CustomerSecrets, "phoneEncryption">, keyId: string, ciphertext: Buffer, bound?: string): string {
  const entry = secrets.phoneEncryption.keys.find((candidate) => candidate.id === keyId);
  if (entry === undefined) {
    throw new Error(`No customer data encryption key has id ${keyId}.`);
  }
  // IV (12 bytes) and tag (16): anything shorter was never written by encryptField.
  if (ciphertext.length < 28) {
    throw new Error("The stored value is too short to be a ciphertext.");
  }
  const decipher = createDecipheriv("aes-256-gcm", entry.key, ciphertext.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(ciphertext.subarray(12, 28));
  if (bound !== undefined) {
    decipher.setAAD(Buffer.from(bound, "utf8"));
  }
  return Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString("utf8");
}

/** A phone number, bound to nothing: customers rows written before field binding existed still decrypt. */
export const encryptPhone = (secrets: CustomerSecrets, e164: string): { keyId: string; ciphertext: Buffer } => encryptField(secrets, e164);

/** The number encrypted by encryptPhone; throws if the key is unknown or the data was altered. */
export const decryptPhone = (secrets: CustomerSecrets, keyId: string, ciphertext: Buffer): string => decryptField(secrets, keyId, ciphertext);

/** The card a recovery email belongs to: its ciphertext decrypts only on that card of that café. */
export interface CardRef {
  cafeId: string;
  cardId: string;
}
const emailBinding = (card: CardRef): string => `card-email:v1\n${card.cafeId.toLowerCase()}\n${card.cardId.toLowerCase()}`;

/** An address encrypted for its card, as the two ciphertext columns. Needs the keyring only (the start-up encryption and its command have no pepper). */
export function encryptCardEmail(secrets: Pick<CustomerSecrets, "phoneEncryption">, card: CardRef, email: string): { email_ciphertext: Buffer; email_key_id: string } {
  const encrypted = encryptField(secrets, email, emailBinding(card));
  return { email_ciphertext: encrypted.ciphertext, email_key_id: encrypted.keyId };
}

/**
 * The four email columns of a card for an address (lower case, as the forms parse it) or for none: the clear value and
 * its lookup as before (the previous release still reads them, migration 0044), and the ciphertext with its key id.
 * Every write of a card's address sets all four from this, in one statement.
 */
export function cardEmailColumns(secrets: CustomerSecrets, card: CardRef, email: string | null): { email: string | null; email_lookup: Buffer | null; email_ciphertext: Buffer | null; email_key_id: string | null } {
  if (email === null) {
    return { email: null, email_lookup: null, email_ciphertext: null, email_key_id: null };
  }
  return { email, email_lookup: emailLookup(secrets, email), ...encryptCardEmail(secrets, card, email) };
}

/** A card's stored address columns, as read. */
export interface StoredCardEmail {
  email: string | null;
  email_ciphertext: Buffer | null;
  email_key_id: string | null;
}

/**
 * A card's address: from its ciphertext when it has one, else the clear value (a card not yet encrypted). A ciphertext
 * that does not decrypt (an unknown key, altered data, another card's) is logged by ids and read as no address, so the
 * page that asked still works.
 */
export function readCardEmail(secrets: Pick<CustomerSecrets, "phoneEncryption">, card: CardRef, stored: StoredCardEmail, log: { error: (fields: Record<string, unknown>, message: string) => void }): string | null {
  if (stored.email_ciphertext === null || stored.email_key_id === null) {
    return stored.email;
  }
  try {
    return decryptField(secrets, stored.email_key_id, stored.email_ciphertext, emailBinding(card));
  } catch {
    // Not the error itself: nothing of the stored value may reach the log.
    log.error({ cafeId: card.cafeId, cardId: card.cardId, keyId: stored.email_key_id }, "card email could not be decrypted");
    return null;
  }
}
