import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DataKeyMissingError,
  dataKeyAvailable,
  decryptField,
  encryptField,
  type FieldContext,
} from "@/server/crypto/data-encryption";

const KEY = "k".repeat(32);
const ctx: FieldContext = { ownerId: "owner-1", field: "cardRecipient.envelopeName" };

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY = KEY;
});
afterEach(() => {
  if (saved === undefined) delete process.env.DATA_ENCRYPTION_KEY;
  else process.env.DATA_ENCRYPTION_KEY = saved;
});

describe("data encryption", () => {
  it("round-trips a value", () => {
    const c = encryptField("Sam and Alex", ctx);
    expect(c.startsWith("d1.")).toBe(true);
    expect(c).not.toContain("Sam");
    expect(decryptField(c, ctx)).toBe("Sam and Alex");
  });

  it("round-trips an empty string and non-ASCII text", () => {
    expect(decryptField(encryptField("", ctx), ctx)).toBe("");
    expect(decryptField(encryptField("Ștefan & Zoë 🎄", ctx), ctx)).toBe("Ștefan & Zoë 🎄");
  });

  it("produces a different ciphertext each time", () => {
    expect(encryptField("x", ctx)).not.toBe(encryptField("x", ctx));
  });

  it("refuses a value moved to another account", () => {
    expect(decryptField(encryptField("x", ctx), { ...ctx, ownerId: "other" })).toBeNull();
  });

  it("refuses a value moved to another field", () => {
    expect(decryptField(encryptField("x", ctx), { ...ctx, field: "card.personalNote" })).toBeNull();
  });

  it("returns null for plain text, a truncated value, and a value under a different key", () => {
    expect(decryptField("Sam and Alex", ctx)).toBeNull();
    expect(decryptField("d1.", ctx)).toBeNull();
    const c = encryptField("secret", ctx);
    expect(decryptField(c.slice(0, 20), ctx)).toBeNull();
    process.env.DATA_ENCRYPTION_KEY = "z".repeat(32);
    expect(decryptField(c, ctx)).toBeNull();
  });

  it("throws DataKeyMissingError when the key is unset or shorter than 32 characters", () => {
    const c = encryptField("x", ctx);
    delete process.env.DATA_ENCRYPTION_KEY;
    expect(dataKeyAvailable()).toBe(false);
    expect(() => encryptField("x", ctx)).toThrow(DataKeyMissingError);
    expect(() => decryptField(c, ctx)).toThrow(DataKeyMissingError);
    process.env.DATA_ENCRYPTION_KEY = "k".repeat(31);
    expect(dataKeyAvailable()).toBe(false);
    expect(() => encryptField("x", ctx)).toThrow(DataKeyMissingError);
    process.env.DATA_ENCRYPTION_KEY = "k".repeat(32);
    expect(dataKeyAvailable()).toBe(true);
  });

  it("does not put the key or plaintext in the error", () => {
    process.env.DATA_ENCRYPTION_KEY = "short-key";
    try {
      encryptField("Sam and Alex", ctx);
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("short-key");
      expect((e as Error).message).not.toContain("Sam");
    }
  });

  it("keeps the purpose string pinned", () => {
    // Generated once under key "k".repeat(32), ownerId "owner-1",
    // field "cardRecipient.envelopeName". If this fails, the HKDF info string,
    // the AAD layout or the prefix changed and stored cards stopped decrypting.
    const PINNED = "d1.K3aw62eEKI9+qktEAXiBUoJ3sMNKeeErNTc3YhHWOfX2IJC0sen65Q==";
    expect(decryptField(PINNED, ctx)).toBe("Sam and Alex");
  });
});
