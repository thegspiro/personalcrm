import { describe, expect, it } from "vitest";
import { giftGroupOf, groupGifts, isGiftStatus, shoppingLink } from "@/lib/gifts";

describe("gift groups", () => {
  it("puts a gift where its next step is", () => {
    expect(giftGroupOf({ status: "IDEA", direction: "OUTGOING" })).toBe("to-buy");
    expect(giftGroupOf({ status: "RESERVED", direction: "OUTGOING" })).toBe("to-buy");
    expect(giftGroupOf({ status: "PURCHASED", direction: "OUTGOING" })).toBe("ready");
    expect(giftGroupOf({ status: "GIVEN", direction: "OUTGOING" })).toBe("given");
  });

  it("never asks you to buy something they gave you", () => {
    expect(giftGroupOf({ status: "IDEA", direction: "INCOMING" })).toBe("received");
  });

  it("keeps the order and leaves empty groups out", () => {
    const groups = groupGifts([
      { id: 1, status: "GIVEN", direction: "OUTGOING" },
      { id: 2, status: "IDEA", direction: "OUTGOING" },
      { id: 3, status: "GIVEN", direction: "OUTGOING" },
    ] as const);
    expect(groups.map((g) => [g.label, g.gifts.map((x) => x.id)])).toEqual([
      ["To buy", [2]],
      ["Given", [1, 3]],
    ]);
  });

  it("knows a status from anything else", () => {
    expect(isGiftStatus("GIVEN")).toBe(true);
    expect(isGiftStatus("given")).toBe(false);
    expect(isGiftStatus(undefined)).toBe(false);
  });
});

describe("shoppingLink", () => {
  it("names the shop", () => {
    expect(shoppingLink(" https://www.example.com/basket?size=2 ")).toEqual({
      href: "https://www.example.com/basket?size=2",
      host: "example.com",
    });
  });

  it.each(["javascript:alert(1)", " JavaScript:alert(1)", "data:text/html,x", "example.com", "", null])(
    "does not offer %s",
    (url) => {
      expect(shoppingLink(url)).toBeNull();
    },
  );
});
