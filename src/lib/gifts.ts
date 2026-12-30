/**
 * Where a gift stands, in the words the list uses. Pure, so the grouping can be
 * tested without a database.
 */

export type GiftStatusValue = "IDEA" | "RESERVED" | "PURCHASED" | "GIVEN";
export type GiftGroupKey = "to-buy" | "ready" | "given" | "received";

export const GIFT_GROUPS: ReadonlyArray<{ key: GiftGroupKey; label: string }> = [
  { key: "to-buy", label: "To buy" },
  { key: "ready", label: "Ready to give" },
  { key: "given", label: "Given" },
  { key: "received", label: "Received" },
];

export function isGiftStatus(value: unknown): value is GiftStatusValue {
  return value === "IDEA" || value === "RESERVED" || value === "PURCHASED" || value === "GIVEN";
}

/**
 * Something they gave you is received whatever its status says: the steps
 * towards giving only mean anything for a gift going the other way.
 */
export function giftGroupOf(gift: {
  status: GiftStatusValue;
  direction: "OUTGOING" | "INCOMING";
}): GiftGroupKey {
  if (gift.direction === "INCOMING") return "received";
  if (gift.status === "GIVEN") return "given";
  return gift.status === "PURCHASED" ? "ready" : "to-buy";
}

/** The groups that have anything in them, in the order the list shows them. */
export function groupGifts<T extends { status: GiftStatusValue; direction: "OUTGOING" | "INCOMING" }>(
  gifts: readonly T[],
): Array<{ key: GiftGroupKey; label: string; gifts: T[] }> {
  return GIFT_GROUPS.map((group) => ({
    ...group,
    gifts: gifts.filter((gift) => giftGroupOf(gift) === group.key),
  })).filter((group) => group.gifts.length > 0);
}

/**
 * A stored link, if it is safe to put behind a tap.
 *
 * The address is free text from a form, an import or a restore, and a
 * `javascript:` one in an `href` runs as this account. Anything that is not
 * plain http or https is not offered as a link at all. The host is what the
 * page shows, so a tap says where it goes.
 */
export function shoppingLink(url: string | null): { href: string; host: string } | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return { href: parsed.href, host: parsed.hostname.replace(/^www\./, "") };
  } catch {
    return null;
  }
}
