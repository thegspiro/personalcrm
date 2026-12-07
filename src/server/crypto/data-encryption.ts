import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encrypting personal text at rest, under `DATA_ENCRYPTION_KEY`.
 *
 * Holiday-card fields hold names, notes, messages, from lines and the
 * account's own return address. They sit in a database that ends up in every
 * backup, so each value is encrypted before it is written. Recipients' mailing
 * addresses are not among them: those are the contacts' own `Address` rows,
 * still plain text, which a card only points at. The key is its own value rather than something derived from
 * `AUTH_SECRET`: rotating the session secret must not make every stored card
 * unreadable, and the reverse.
 *
 * Each ciphertext is bound to the account and the field it was written for
 * (as AES-GCM additional authenticated data), so a value copied to another
 * account or column fails to decrypt instead of surfacing there.
 *
 * A missing or too-short key is an error, never a fallback: nothing here ever
 * stores plain text, and nothing blanks a stored value because the key went
 * away. Callers check `dataKeyAvailable()` and stop the card feature.
 *
 * Same layout as `secrets.ts` (IV, tag, body), different prefix and key. Without
 * a `server-only` marker for the same reason: pure `node:crypto`, and the
 * marker would only stop it being tested directly.
 */

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = "d1.";
const MIN_KEY_LENGTH = 32;

/**
 * The HKDF `salt` for the data key. **Load-bearing and permanent**: changing
 * it makes every stored card value undecryptable.
 */
const KEY_PURPOSE = "personalcrm-card-data";

export type DataField =
  | "cardRecipient.envelopeName"
  | "cardRecipient.greetingName"
  | "cardRecipient.notes"
  | "cardSeasonMessage.body"
  | "card.personalNote"
  | "card.fromLine"
  | "userPreference.cardFromLine"
  | "userPreference.cardReturnAddress";

export interface FieldContext {
  ownerId: string;
  field: DataField;
}

/** The key is unset or too short. Carries no value, so it is safe to log. */
export class DataKeyMissingError extends Error {
  constructor() {
    super("DATA_ENCRYPTION_KEY is missing or shorter than 32 characters.");
    this.name = "DataKeyMissingError";
  }
}

/** Whether the card feature can read and write encrypted fields. */
export function dataKeyAvailable(): boolean {
  const value = process.env.DATA_ENCRYPTION_KEY;
  return !!value && value.length >= MIN_KEY_LENGTH;
}

function encryptionKey(): Buffer {
  const value = process.env.DATA_ENCRYPTION_KEY;
  if (!value || value.length < MIN_KEY_LENGTH) throw new DataKeyMissingError();
  return Buffer.from(hkdfSync("sha256", value, KEY_PURPOSE, ALGORITHM, 32));
}

function aad(ctx: FieldContext): Buffer {
  return Buffer.from(`${ctx.ownerId}:${ctx.field}`, "utf8");
}

/** Encrypt a value. The result is safe to store as plain text. */
export function encryptField(plaintext: string, ctx: FieldContext): string {
  const key = encryptionKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(aad(ctx));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${Buffer.concat([iv, tag, encrypted]).toString("base64")}`;
}

/**
 * Decrypt a stored value, or null if it cannot be read.
 *
 * Null covers plain text, a truncated payload, a different key, and a value
 * written for another account or field. A missing key is different and throws:
 * returning null there would look like an unreadable value, and callers must
 * not blank or overwrite what they cannot read.
 */
export function decryptField(stored: string, ctx: FieldContext): string | null {
  const key = encryptionKey();
  if (!stored.startsWith(PREFIX)) return null;
  try {
    const raw = Buffer.from(stored.slice(PREFIX.length), "base64");
    // An empty plaintext is a valid value: IV + tag and no body.
    if (raw.length < IV_BYTES + TAG_BYTES) return null;

    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const body = raw.subarray(IV_BYTES + TAG_BYTES);

    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAAD(aad(ctx));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
