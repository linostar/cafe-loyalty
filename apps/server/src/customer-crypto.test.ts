import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cardEmailColumns, decryptPhone, emailLookup, encryptCardEmail, encryptPhone, phoneLookup, readCardEmail, signCardQr, verifyCardQr, type CustomerSecrets } from "./customer-crypto.js";

const secrets = (): CustomerSecrets => ({
  phoneLookupPepper: randomBytes(32),
  phoneEncryption: { keys: [{ id: "p2", key: randomBytes(32) }, { id: "p1", key: randomBytes(32) }] },
  cardQr: { keys: [{ id: "q2", key: randomBytes(32) }, { id: "q1", key: randomBytes(32) }] },
});
const card = { cardId: "6f1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f40", cafeId: "0b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1d", epoch: 2 };

describe("lookups", () => {
  it("are stable per pepper and keep phones and emails apart", () => {
    const s = secrets();
    expect(phoneLookup(s, "+96170123456").equals(phoneLookup(s, "+96170123456"))).toBe(true);
    expect(phoneLookup(s, "+96170123456").equals(phoneLookup(secrets(), "+96170123456"))).toBe(false);
    expect(phoneLookup(s, "x").equals(emailLookup(s, "x"))).toBe(false);
  });
});

describe("phone encryption", () => {
  it("round-trips with the newest key and a fresh IV each time", () => {
    const s = secrets();
    const first = encryptPhone(s, "+96170123456");
    const second = encryptPhone(s, "+96170123456");
    expect(first.keyId).toBe("p2");
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
    expect(decryptPhone(s, first.keyId, first.ciphertext)).toBe("+96170123456");
  });

  it("refuses altered data and unknown keys", () => {
    const s = secrets();
    const { keyId, ciphertext } = encryptPhone(s, "+96170123456");
    const altered = Buffer.from(ciphertext);
    altered[altered.length - 1] = (altered[altered.length - 1] ?? 0) ^ 1;
    expect(() => decryptPhone(s, keyId, altered)).toThrow();
    expect(() => decryptPhone(s, "p9", ciphertext)).toThrow("No customer data encryption key has id p9.");
    // Shorter than an IV and a tag: refused before any decryption, for a number and for an address alike.
    for (const short of [Buffer.alloc(0), ciphertext.subarray(0, 27)]) {
      expect(() => decryptPhone(s, keyId, short)).toThrow("The stored value is too short to be a ciphertext.");
      const logged: unknown[] = [];
      const ref = { cafeId: card.cafeId, cardId: card.cardId };
      expect(readCardEmail(s, ref, { email: null, email_ciphertext: short, email_key_id: keyId }, { error: (fields) => logged.push(fields) })).toBeNull();
      expect(logged).toEqual([{ ...ref, keyId }]);
    }
  });
});

describe("card QR codes", () => {
  it("verify when signed with any listed key, and sign with the newest", () => {
    const s = secrets();
    const token = signCardQr(s, card);
    expect(token).toContain(".q2.");
    expect(verifyCardQr(s, token)).toEqual(card);
    const older = signCardQr({ ...s, cardQr: { keys: [s.cardQr.keys[1] ?? { id: "", key: Buffer.alloc(0) }] } }, card);
    expect(verifyCardQr(s, older)).toEqual(card);
  });

  it("accept exactly one spelling of the signature", () => {
    const s = secrets();
    const token = signCardQr(s, card);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const accepted = Array.from(alphabet).filter((last) => verifyCardQr(s, `${token.slice(0, -1)}${last}`) !== null);
    expect(accepted).toEqual([token.slice(-1)]);
  });

  it("refuse any change to the card, café, epoch, key or signature", () => {
    const s = secrets();
    const token = signCardQr(s, card);
    for (const forged of [
      token.replace(card.cardId, "7f1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f40"),
      token.replace(card.cafeId, "1b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1d"),
      token.replace(".2.q2.", ".3.q2."),
      token.replace(".q2.", ".q1."),
      // A middle character of the mac.
      `${token.slice(0, -20)}${token.at(-20) === "A" ? "B" : "A"}${token.slice(-19)}`,
      signCardQr(secrets(), card),
    ]) {
      expect(verifyCardQr(s, forged)).toBeNull();
    }
  });
});

describe("card email encryption", () => {
  const ref = { cafeId: card.cafeId, cardId: card.cardId };
  const refuse = {
    error: () => {
      throw new Error("The address did not decrypt.");
    },
  };

  it("still decrypts a phone number stored before fields were bound to their row", () => {
    // As encryptPhone wrote it before this change: AES-256-GCM, IV, tag, ciphertext, no associated data.
    const s = secrets();
    const [newest] = s.phoneEncryption.keys;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", newest?.key ?? Buffer.alloc(32), iv);
    const encrypted = Buffer.concat([cipher.update("+96170123456", "utf8"), cipher.final()]);
    expect(decryptPhone(s, "p2", Buffer.concat([iv, cipher.getAuthTag(), encrypted]))).toBe("+96170123456");
  });

  it("gives the four columns of an address, or of none, and reads the address back from the ciphertext alone", () => {
    const s = secrets();
    const columns = cardEmailColumns(s, ref, "rana@example.com");
    expect(columns).toMatchObject({ email: "rana@example.com", email_key_id: "p2" });
    expect(columns.email_lookup?.equals(emailLookup(s, "rana@example.com"))).toBe(true);
    expect(columns.email_ciphertext?.includes("rana")).toBe(false);
    expect(columns.email_ciphertext?.equals(cardEmailColumns(s, ref, "rana@example.com").email_ciphertext ?? Buffer.alloc(0))).toBe(false);
    expect(readCardEmail(s, ref, { ...columns, email: null }, refuse)).toBe("rana@example.com");
    expect(cardEmailColumns(s, ref, null)).toEqual({ email: null, email_lookup: null, email_ciphertext: null, email_key_id: null });
  });

  it("reads the clear value of a card that has no ciphertext yet", () => {
    expect(readCardEmail(secrets(), ref, { email: "rana@example.com", email_ciphertext: null, email_key_id: null }, refuse)).toBe("rana@example.com");
    expect(readCardEmail(secrets(), ref, { email: null, email_ciphertext: null, email_key_id: null }, refuse)).toBeNull();
  });

  it("does not decrypt on another card, in another café, when altered or with an unknown key: no address, and a log line with ids only", () => {
    const s = secrets();
    const stored = { email: "decoy@example.org", ...encryptCardEmail(s, ref, "rana@example.com") };
    const altered = Buffer.from(stored.email_ciphertext);
    altered[altered.length - 1] = (altered[altered.length - 1] ?? 0) ^ 1;
    const attempts: [typeof ref, typeof stored][] = [
      [{ ...ref, cardId: "6f1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f41" }, stored],
      [{ ...ref, cafeId: "0b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1e" }, stored],
      [ref, { ...stored, email_ciphertext: altered }],
      [ref, { ...stored, email_key_id: "p9" }],
    ];
    for (const [where, what] of attempts) {
      const logged: unknown[] = [];
      // Never the clear value beside it either: a ciphertext that fails is no address.
      expect(readCardEmail(s, where, what, { error: (fields, message) => logged.push([fields, message]) })).toBeNull();
      expect(logged).toEqual([[{ cafeId: where.cafeId, cardId: where.cardId, keyId: what.email_key_id }, "card email could not be decrypted"]]);
    }
  });
});
