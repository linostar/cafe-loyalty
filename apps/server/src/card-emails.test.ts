import { describe, expect, it } from "vitest";
import { emailEncryptionComplete } from "./card-emails.js";

describe("emailEncryptionComplete (the encrypt-card-emails command's exit status)", () => {
  it("is true only when no café failed and no address is left without a ciphertext", () => {
    expect(emailEncryptionComplete({ encrypted: 0, failedCafes: 0, remaining: 0 })).toBe(true);
    expect(emailEncryptionComplete({ encrypted: 12, failedCafes: 0, remaining: 0 })).toBe(true);
    // A card that changed during the pass, or a café that failed: not proven, whatever was encrypted.
    expect(emailEncryptionComplete({ encrypted: 12, failedCafes: 0, remaining: 1 })).toBe(false);
    expect(emailEncryptionComplete({ encrypted: 12, failedCafes: 1, remaining: 0 })).toBe(false);
  });
});
