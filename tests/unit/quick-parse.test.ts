import { describe, expect, it } from "vitest";
import { diffPlainDays } from "@/lib/dates";
import {
  needsDisambiguation,
  quickParse,
  touchesPrivateContact,
  type ParseContact,
  type ParseType,
  type ParseLocation,
} from "@/lib/quick-parse";

/**
 * The local quick-add parser.
 *
 * Everything here runs on the user's own machine with no key and no network,
 * so these tests are the real coverage for the feature — the optional Claude
 * layer only ever produces a better reading of the same shape.
 */

/** A Wednesday, mid-morning in New York. */
const NOW = new Date("2026-03-11T14:30:00Z");
const TZ = "America/New_York";

const contact = (
  id: string,
  firstName: string,
  lastName: string | null = null,
  extra: Partial<ParseContact> = {},
): ParseContact => ({ id, firstName, lastName, ...extra });

const CONTACTS: ParseContact[] = [
  contact("sarah", "Sarah", "Whitfield"),
  contact("marcus", "Marcus", "Bell", { nickname: "Mars" }),
  contact("priya", "Priya", "Raman"),
];

const TYPES: ParseType[] = [
  { id: "t-coffee", slug: "coffee", label: "Coffee" },
  { id: "t-call", slug: "call", label: "Call" },
  { id: "t-video", slug: "video-call", label: "Video call" },
  { id: "t-meal", slug: "meal", label: "Meal" },
];

const LOCATIONS: ParseLocation[] = [
  { id: "l-north", name: "Northside Cafe" },
  { id: "l-coffee-house", name: "The Coffee House" },
  { id: "l-alamo", name: "The Alamo" },
];

function parse(
  input: string,
  contacts: ParseContact[] = CONTACTS,
  locations: ParseLocation[] = [],
) {
  return quickParse(input, { contacts, types: TYPES, locations, now: NOW, timeZone: TZ });
}

describe("people", () => {
  it("matches someone by first name", () => {
    const result = parse("coffee with Sarah");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
    expect(result.ambiguous).toEqual([]);
  });

  it("matches a full name in preference to a first name", () => {
    const result = parse("coffee with Sarah Whitfield");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
    expect(result.unknownNames).toEqual([]);
  });

  it("matches a nickname", () => {
    const result = parse("call with Mars");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["marcus"]);
  });

  it("matches several people at once", () => {
    const result = parse("meal with Sarah and Priya");
    expect(result.contacts.map((m) => m.contact.id).sort()).toEqual(["priya", "sarah"]);
  });

  it("does not match a name embedded in another word", () => {
    // "Sarahs" is not Sarah, and "Marcusson" is not Marcus.
    const result = parse("read about Marcusson today");
    expect(result.contacts).toEqual([]);
  });

  it("offers an unrecognised name as someone new", () => {
    const result = parse("lunch with Nadia");
    expect(result.contacts).toEqual([]);
    expect(result.unknownNames).toEqual(["Nadia"]);
  });

  it("does not mistake ordinary words for names", () => {
    const result = parse("coffee with Sarah and we talked about the move");
    expect(result.unknownNames).toEqual([]);
  });
});

describe("people who share a name", () => {
  /** An uncle and a cousin, both John. */
  const JOHNS: ParseContact[] = [
    contact("uncle", "John", "Whitfield"),
    contact("cousin", "John", "Bell"),
    contact("sarah", "Sarah", "Whitfield"),
  ];

  it("refuses to choose between two people with the same first name", () => {
    const result = parse("coffee with John", JOHNS);

    // The wrong John would be filed silently and be nearly impossible to
    // notice later, so nothing is matched until you say which.
    expect(result.contacts).toEqual([]);
    expect(result.ambiguous).toHaveLength(1);
    expect(result.ambiguous[0].matchedText).toBe("John");
    expect(result.ambiguous[0].candidates.map((c) => c.id).sort()).toEqual(["cousin", "uncle"]);
    expect(needsDisambiguation(result)).toBe(true);
  });

  it("does not treat an ambiguous name as an unknown person", () => {
    // Offering to create a third John would be the worst of both worlds.
    const result = parse("coffee with John", JOHNS);
    expect(result.unknownNames).toEqual([]);
  });

  it("resolves when the surname is given", () => {
    const result = parse("coffee with John Bell", JOHNS);
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["cousin"]);
    expect(result.ambiguous).toEqual([]);
    expect(needsDisambiguation(result)).toBe(false);
  });

  it("resolves a bare name by elimination once the other is pinned", () => {
    const result = parse("dinner with John Whitfield and John", JOHNS);

    // Only two people answer to John and one has been named in full, so the
    // bare one is the other by elimination — a deduction, not a guess.
    expect(result.contacts.map((m) => m.contact.id).sort()).toEqual(["cousin", "uncle"]);
    expect(result.ambiguous).toEqual([]);
  });

  it("stays ambiguous when elimination still leaves a choice", () => {
    const three = [...JOHNS, contact("friend", "John", "Okoye")];
    const result = parse("dinner with John Whitfield and John", three);

    expect(result.contacts.map((m) => m.contact.id)).toEqual(["uncle"]);
    expect(result.ambiguous).toHaveLength(1);
    expect(result.ambiguous[0].candidates.map((c) => c.id).sort()).toEqual([
      "cousin",
      "friend",
    ]);
  });

  it("never offers to create a person whose name it already knows", () => {
    // Two unresolved Johns: the leftover must not come back as a stranger and
    // offer to add a third John to the address book.
    const result = parse("dinner with John and John", JOHNS);
    expect(result.unknownNames).toEqual([]);
    expect(result.ambiguous.length).toBeGreaterThan(0);
  });

  it("still matches an unambiguous name alongside an ambiguous one", () => {
    const result = parse("coffee with John and Sarah", JOHNS);
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
    expect(result.ambiguous).toHaveLength(1);
  });
});

describe("dates", () => {
  it("reads yesterday", () => {
    const result = parse("coffee with Sarah yesterday");
    expect(result.date).toEqual({ year: 2026, month: 3, day: 10 });
    expect(result.dateText).toBe("yesterday");
  });

  it("reads a range of days as a start and an end", () => {
    const result = parse("trip with Sarah 3-10 Feb");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
    expect(result.date).toEqual({ year: 2026, month: 2, day: 3 });
    expect(result.endDate).toEqual({ year: 2026, month: 2, day: 10 });
    expect(result.dateText).toBe("3-10 Feb");
  });

  it("reads a range that is spelled out, and one that crosses a month", () => {
    expect(parse("hiking with Priya from last Friday to Sunday")).toMatchObject({
      date: { year: 2026, month: 3, day: 6 },
      endDate: { year: 2026, month: 3, day: 8 },
    });
    expect(parse("trip with Marcus Feb 27 - Mar 2")).toMatchObject({
      date: { year: 2026, month: 2, day: 27 },
      endDate: { year: 2026, month: 3, day: 2 },
    });
  });

  it("gives a single day no end", () => {
    expect(parse("coffee with Sarah yesterday").endDate).toBeNull();
    expect(parse("coffee with Sarah").endDate).toBeNull();
  });

  it("does not turn a range of hours into a range of days", () => {
    // "10-11am" is a range to the date reader as well, inside one morning.
    const result = parse("call with Priya 10-11am yesterday");
    expect(result.date).toEqual({ year: 2026, month: 3, day: 10 });
    expect(result.endDate).toBeNull();
  });

  it("does not make a range of hours overnight in an account behind the server", () => {
    // The date reader works in the server's zone. Where that is UTC, 7am and
    // 8am are 11pm and midnight in Los Angeles — two calendar days — and
    // comparing the converted instants proposed an end date for a one-hour
    // call. The span is counted from the days the phrase named instead, so
    // this holds whatever zone the suite runs in.
    const result = quickParse("call with Priya 7-8am yesterday", {
      contacts: CONTACTS,
      types: TYPES,
      locations: [],
      now: NOW,
      timeZone: "America/Los_Angeles",
    });
    expect(result.endDate).toBeNull();
  });

  it("reads a range that names its own zone in the account's days", () => {
    // 11pm and 1am UTC are two calendar days in the phrase and one afternoon
    // in Los Angeles. With the zone stated the instants are exact, so here it
    // is the phrase's days that would mislead.
    const options = { contacts: CONTACTS, types: TYPES, locations: [], now: NOW };
    const afternoon = quickParse("call with Priya Dec 3 11pm UTC to Dec 4 1am UTC", {
      ...options,
      timeZone: "America/Los_Angeles",
    });
    expect(afternoon.date).toMatchObject({ month: 12, day: 3 });
    expect(afternoon.endDate).toBeNull();

    // And the mirror image: one UTC day that is two in Auckland.
    const overnight = quickParse("call with Priya Dec 3 10am UTC to Dec 3 1pm UTC", {
      ...options,
      timeZone: "Pacific/Auckland",
    });
    expect(overnight.date).toMatchObject({ month: 12, day: 3 });
    expect(overnight.endDate).toMatchObject({ month: 12, day: 4 });
  });

  it("counts days, not made-up noons, when a zoned range names no times", () => {
    // The zone is certain and the hour is not: the date reader fills in noon
    // at both ends, and across Chicago's clock change on 1 November both of
    // those land on the 1st — which dropped the end day.
    const result = quickParse("trip with Sarah Nov 1 2026 ICT to Nov 2 2026 ICT", {
      contacts: CONTACTS,
      types: TYPES,
      locations: [],
      now: NOW,
      timeZone: "America/Chicago",
    });
    expect(diffPlainDays(result.date!, result.endDate!)).toBe(1);
  });

  it("keeps a range the same length in an account far ahead of the server", () => {
    const result = quickParse("trip with Sarah 3-10 Feb", {
      contacts: CONTACTS,
      types: TYPES,
      locations: [],
      now: NOW,
      timeZone: "Pacific/Auckland",
    });
    expect(diffPlainDays(result.date!, result.endDate!)).toBe(7);
  });

  it("reads a bare weekday as the one just gone", () => {
    // Backfilling is about the past — a bare "Monday" is not next Monday.
    const result = parse("call with Priya Monday");
    expect(result.date).toEqual({ year: 2026, month: 3, day: 9 });
  });

  it("prefers the longer date phrase", () => {
    // "last Tuesday" from a Wednesday reads as the Tuesday just gone. What
    // matters here is that the whole phrase is consumed rather than a bare
    // "Tuesday" being matched and "last" left in the title.
    const result = parse("coffee with Sarah last Tuesday");
    expect(result.dateText).toBe("last Tuesday");
    expect(result.date).toEqual({ year: 2026, month: 3, day: 10 });
    expect(result.title).not.toContain("last");
  });

  it("reads a relative span", () => {
    const result = parse("meal with Marcus 3 weeks ago");
    expect(result.date).toEqual({ year: 2026, month: 2, day: 18 });
  });

  it("does not let the date parser swallow a person's name", () => {
    // April, May and June are all names as well as months. Reading the month
    // would lose the person entirely and file the interaction against nobody.
    const seasonal = [contact("april", "April", "Nkemdirim")];
    const result = parse("coffee with April", seasonal);

    expect(result.contacts.map((m) => m.contact.id)).toEqual(["april"]);
    expect(result.date).toBeNull();
  });

  it("still reads a real date alongside a date-like name", () => {
    const seasonal = [contact("april", "April", "Nkemdirim")];
    const result = parse("coffee with April yesterday", seasonal);

    expect(result.contacts.map((m) => m.contact.id)).toEqual(["april"]);
    expect(result.date).toEqual({ year: 2026, month: 3, day: 10 });
  });

  it("leaves the date unset when the line has none", () => {
    const result = parse("coffee with Sarah");
    expect(result.date).toBeNull();
    expect(result.dateText).toBeNull();
  });

  it("resolves the date in the account's timezone, not the server's", () => {
    // 00:30 UTC on the 12th is still the 11th in New York. Reading this in the
    // wrong zone files the interaction a day out.
    const lateNight = new Date("2026-03-12T00:30:00Z");
    const result = quickParse("coffee with Sarah today", {
      contacts: CONTACTS,
      types: TYPES,
      locations: [],
      now: lateNight,
      timeZone: TZ,
    });
    expect(result.date).toEqual({ year: 2026, month: 3, day: 11 });
  });

  it("survives a spring-forward boundary", () => {
    // US DST began on 2026-03-08. "3 days ago" from the 11th crosses it, and
    // naive millisecond arithmetic lands an hour — and sometimes a day — out.
    const result = parse("coffee with Sarah 3 days ago");
    expect(result.date).toEqual({ year: 2026, month: 3, day: 8 });
  });
});

describe("interaction types", () => {
  it("matches a type by label", () => {
    expect(parse("coffee with Sarah").type?.id).toBe("t-coffee");
  });

  it("prefers the longer type name", () => {
    // "video call" must not be read as "call".
    expect(parse("video call with Priya").type?.id).toBe("t-video");
  });

  it("matches a slug written with a space", () => {
    expect(parse("Video Call with Priya").type?.id).toBe("t-video");
  });

  it("matches a type the user renamed or invented", () => {
    const custom: ParseType[] = [{ id: "t-quiz", slug: "pub-quiz", label: "Pub quiz" }];
    const result = quickParse("pub quiz with Sarah", {
      contacts: CONTACTS,
      types: custom,
      locations: [],
      now: NOW,
      timeZone: TZ,
    });
    expect(result.type?.id).toBe("t-quiz");
  });

  it("leaves the type unset when nothing matches", () => {
    expect(parse("wandered around with Sarah").type).toBeNull();
  });
});

describe("title and notes", () => {
  it("keeps commentary after a comma as notes", () => {
    const result = parse("coffee with Sarah yesterday, she got the promotion");
    expect(result.notes).toBe("she got the promotion");
    expect(result.title).not.toContain("promotion");
  });

  it("falls back to a readable title when the line is only a type and a person", () => {
    const result = parse("coffee with Sarah");
    expect(result.title).toBe("Coffee with Sarah");
  });

  it("keeps a real title when one was written", () => {
    const result = parse("coffee with Sarah about the house move");
    expect(result.title.toLowerCase()).toContain("house move");
  });

  it("does not leave dangling joining words in the title", () => {
    const result = parse("coffee with Sarah");
    expect(result.title).not.toMatch(/\bwith\s*$/);
  });
});

/**
 * A possessive name is grammar, not just a participant.
 *
 * Cutting it out the way a plain "with Sarah" is cut leaves "First time at 's
 * place" — a title with a hole in it that nothing downstream can repair, and
 * which the app had no way to correct after the fact.
 */
describe("possessive names", () => {
  it("keeps the person in the title when the name is possessive", () => {
    const result = parse("First time at Sarah's place");
    expect(result.title).toBe("First time at Sarah's place");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
  });

  it("keeps a possessive that ends in s without an extra one", () => {
    const withChris = [...CONTACTS, contact("chris", "Chris")];
    const result = parse("dinner at Chris' house", withChris);
    expect(result.title).toBe("dinner at Chris' house");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["chris"]);
  });

  it("keeps a possessive written with a curly apostrophe", () => {
    const result = parse("lunch at Sarah\u2019s flat");
    expect(result.title).toBe("lunch at Sarah\u2019s flat");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
  });

  it("keeps an ambiguous possessive in the title while still asking who", () => {
    const twoJohns = [contact("j1", "John", "Reed"), contact("j2", "John", "Diaz")];
    const result = parse("hangout at John's place", twoJohns);
    expect(result.title).toBe("hangout at John's place");
    expect(needsDisambiguation(result)).toBe(true);
  });

  it("does not offer to create a contact named after the possessive", () => {
    const result = parse("party at Sarah's, met her sister");
    expect(result.unknownNames).not.toContain("Sarah's");
    expect(result.unknownNames).not.toContain("Sarah");
  });

  it("reads a stranger's possessive as the stranger, not as the possessive", () => {
    const result = parse("drinks at Bob's afterwards");
    expect(result.unknownNames).toEqual(["Bob"]);
  });

  it("still drops a plain participant name from the title", () => {
    const result = parse("coffee with Sarah about the house move");
    expect(result.title).not.toContain("Sarah");
    expect(result.title.toLowerCase()).toContain("house move");
  });

  it("does not let a month-named person become a date once kept in the title", () => {
    // The reason names are masked rather than left in place: chrono would read
    // the "April" in "April's place" as the first of April and file the
    // evening under a day nobody typed.
    const withApril = [contact("april", "April")];
    const result = parse("hangout at April's place", withApril);
    expect(result.title).toBe("hangout at April's place");
    expect(result.date).toBeNull();
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["april"]);
  });

  it("handles two possessives on one line", () => {
    const result = parse("started at Sarah's then on to Priya's");
    expect(result.title).toBe("started at Sarah's then on to Priya's");
    expect(result.contacts.map((m) => m.contact.id).sort()).toEqual(["priya", "sarah"]);
  });

  it("keeps a possessive nickname", () => {
    const result = parse("watched the game at Mars' flat");
    expect(result.title).toBe("watched the game at Mars' flat");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["marcus"]);
  });

  it("leaves no mask characters in the title or notes", () => {
    const result = parse("coffee with Sarah at Priya's yesterday, good chat");
    expect(result.title).not.toMatch(/[\ue000-\ue1ff]/);
    expect(result.notes ?? "").not.toMatch(/[\ue000-\ue1ff]/);
  });
});

describe("privacy", () => {
  it("flags a matched private contact", () => {
    const withPrivate = [contact("secret", "Robin", null, { isPrivate: true })];
    expect(touchesPrivateContact(parse("coffee with Robin", withPrivate))).toBe(true);
  });

  it("flags a private candidate even before you have chosen", () => {
    // Whichever John you pick, the line naming "John" must not be sent.
    const johns = [
      contact("a", "John", "Whitfield"),
      contact("b", "John", "Bell", { isPrivate: true }),
    ];
    const result = parse("coffee with John", johns);
    expect(result.ambiguous).toHaveLength(1);
    expect(touchesPrivateContact(result)).toBe(true);
  });

  it("says nothing is private when nobody is", () => {
    expect(touchesPrivateContact(parse("coffee with Sarah"))).toBe(false);
  });
});

describe("empty input", () => {
  it("returns an empty result rather than throwing", () => {
    const result = parse("   ");
    expect(result.contacts).toEqual([]);
    expect(result.ambiguous).toEqual([]);
    expect(result.title).toBe("");
    expect(needsDisambiguation(result)).toBe(false);
  });
});

describe("places", () => {
  it("captures a venue instead of putting it in the title", () => {
    const result = parse("Coffee with Sarah at Northside Cafe");

    expect(result.place?.matchedText).toBe("Northside Cafe");
    expect(result.place?.location).toBeNull();
    expect(result.place?.via).toBe("preposition");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
    expect(result.title).not.toContain("Northside");
  });

  it("never offers the words of a venue as people to create", () => {
    // The regression this whole pass exists for: "Northside" and "Cafe" were
    // offered as new contacts, pre-ticked, so confirming the line made two.
    const result = parse("Coffee with Sarah at Northside Cafe");
    expect(result.unknownNames).toEqual([]);
  });

  it("never offers a date word as a person to create", () => {
    // Strangers used to be decided before the date reader had run.
    expect(parse("coffee with Sarah Tuesday").unknownNames).toEqual([]);
    expect(parse("coffee with Sarah last Tuesday").unknownNames).toEqual([]);
  });

  it("does not read a bare city after 'in' as a place", () => {
    // Only "at" is a venue cue. "in" carries far too much else — "talked in
    // Spanish", "wrote in French" would each become a place, and a junk place
    // is the more expensive mistake. The cost is that a bare city is still
    // offered as someone to create, which is the lesser wrong and is one
    // unticked box rather than a row nobody asked for.
    const result = parse("dinner in Boston");
    expect(result.place).toBeNull();
    expect(result.unknownNames).toEqual(["Boston"]);
  });

  it("reads a city as a place once it is recorded as one", () => {
    // The escape hatch for the case above: name it once and it matches ever
    // after, without the parser having to guess what a city is.
    const withCity = [...LOCATIONS, { id: "l-boston", name: "Boston" }];
    const result = parse("dinner at Boston", CONTACTS, withCity);
    expect(result.place?.location?.id).toBe("l-boston");
    expect(result.unknownNames).toEqual([]);
  });

  it("matches a place the account already has, by id", () => {
    const result = parse("coffee with Sarah at Northside Cafe", CONTACTS, LOCATIONS);
    expect(result.place?.via).toBe("known");
    expect(result.place?.location?.id).toBe("l-north");
  });

  it("folds case and repeated whitespace when matching a known place", () => {
    const result = parse("coffee at   northside   cafe", CONTACTS, LOCATIONS);
    expect(result.place?.location?.id).toBe("l-north");
  });

  it("finds a known place named without a preposition", () => {
    const result = parse("Northside Cafe with Sarah", CONTACTS, LOCATIONS);
    expect(result.place?.location?.id).toBe("l-north");
  });

  it("does not let the type reader tear a word out of a place name", () => {
    // "The Coffee House" contains "coffee", which is also a type label. Places
    // run first precisely so the venue survives intact.
    const result = parse("met Priya at The Coffee House", CONTACTS, LOCATIONS);
    expect(result.place?.location?.id).toBe("l-coffee-house");
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["priya"]);
  });

  it("keeps a leading 'the' rather than quietly matching a different place", () => {
    // `normalizeLocationName` holds "The Alamo" and "Alamo" apart, and the
    // parser must not disagree with it.
    const result = parse("drinks at The Alamo");
    expect(result.place?.matchedText).toBe("The Alamo");
  });

  it("prefers a person over a place named after one", () => {
    const withDiner = [...LOCATIONS, { id: "l-sarahs", name: "Sarah's Diner" }];
    const result = parse("coffee at Sarah's Diner", CONTACTS, withDiner);

    // Sarah is a contact, so she is masked before places are looked at. Filing
    // this against the person is the documented precedence.
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
    expect(result.place?.location?.id).not.toBe("l-sarahs");
  });

  it("treats somewhere ordinary as no place at all", () => {
    for (const line of ["drinks at home", "call at the office", "lunch at work"]) {
      expect(parse(line).place, line).toBeNull();
      expect(parse(line).unknownNames, line).toEqual([]);
    }
  });

  it("does not take a date into the venue name", () => {
    const result = parse("coffee with Sarah at Northside Cafe yesterday");
    expect(result.place?.matchedText).toBe("Northside Cafe");
    expect(result.date).toEqual({ year: 2026, month: 3, day: 10 });
  });

  it("stops the venue at a comma so the notes survive", () => {
    const result = parse("Coffee with Sarah at Northside Cafe, she got the promotion");
    expect(result.place?.matchedText).toBe("Northside Cafe");
    expect(result.notes).toBe("she got the promotion");
  });

  it("reads a possessive as somebody's home, not a venue", () => {
    // "at Bob's" is Bob's place. Creating a venue called "Bob's" would be the
    // wrong record and would lose the person entirely.
    const result = parse("drinks at Bob's afterwards");
    expect(result.place).toBeNull();
    expect(result.unknownNames).toEqual(["Bob"]);
  });

  it("leaves no mask characters behind in the title or notes", () => {
    const result = parse("Coffee with Sarah at Northside Cafe, good chat");
    expect(result.title).not.toMatch(/[-]/);
    expect(result.notes ?? "").not.toMatch(/[-]/);
  });

  it("has no place when the line names none", () => {
    expect(parse("coffee with Sarah yesterday").place).toBeNull();
  });
});

describe("places named before the person", () => {
  it("keeps the venue when a participant follows it", () => {
    // The participant is already a mask by the time the venue is read, and it
    // sits inside the "at ..." phrase. Rejecting any phrase containing a mask
    // threw the whole venue away and offered its words as people to create.
    const result = parse("Coffee at Northside Cafe with Sarah");

    expect(result.place?.matchedText).toBe("Northside Cafe");
    expect(result.unknownNames).toEqual([]);
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
    expect(result.title).not.toContain("Northside");
  });

  it("matches a known place named before the person", () => {
    const result = parse("Coffee at Northside Cafe with Sarah", CONTACTS, LOCATIONS);
    expect(result.place?.location?.id).toBe("l-north");
    expect(result.unknownNames).toEqual([]);
  });

  it("still refuses a possessive, which is a person's home", () => {
    // The other shape a mask takes in that position, and the reason the guard
    // exists: a mask at the very start still rejects.
    const result = parse("drinks at Sarah's place with Priya");
    expect(result.place).toBeNull();
  });

  it("stops the venue at the person rather than swallowing the joining word", () => {
    const result = parse("Coffee at The Alamo and Sarah came too");
    expect(result.place?.matchedText).toBe("The Alamo");
  });

  it("takes the at-sign with the venue instead of leaving it as the title", () => {
    // "@" is not a word character, so a `\b` before it never matched after a
    // space and the sign survived as a one-character title.
    const result = parse("Coffee with Sarah @ Northside Cafe", CONTACTS, LOCATIONS);
    expect(result.place?.location?.id).toBe("l-north");
    expect(result.title).toBe("Coffee with Sarah");
    expect(result.title).not.toContain("@");
  });

  it("reads an at-sign venue it does not know yet", () => {
    const result = parse("Coffee with Sarah @ Northside Cafe");
    expect(result.place?.matchedText).toBe("Northside Cafe");
    expect(result.unknownNames).toEqual([]);
  });
});

describe("places and the sentence about them", () => {
  it("does not read a venue out of the commentary", () => {
    // Where it happened is said before the comma. Scanning the whole line also
    // ate the note, cutting it down to "talked about".
    const result = parse("Coffee with Sarah, talked about Northside Cafe", CONTACTS, LOCATIONS);

    expect(result.place).toBeNull();
    expect(result.notes).toBe("talked about Northside Cafe");
  });

  it("still reads a venue stated before the commentary", () => {
    const result = parse("Coffee at Northside Cafe, she got the promotion", CONTACTS, LOCATIONS);
    expect(result.place?.location?.id).toBe("l-north");
    expect(result.notes).toBe("she got the promotion");
  });

  it("matches an alias that carries a comma of its own", () => {
    // The note boundary is the first comma, so an accepted alias containing
    // one could never be found: quick add missed the known place entirely and
    // proposed a brand new one called "Washington".
    const withComma: ParseLocation[] = [
      ...LOCATIONS,
      { id: "l-dc", name: "Union Station", locationAliases: [{ value: "Washington, D.C." }] },
    ];
    const result = parse("Dinner at Washington, D.C.", CONTACTS, withComma);
    expect(result.place?.location?.id).toBe("l-dc");
    expect(result.place?.matchedText).toBe("Washington, D.C.");
    expect(result.notes).toBeFalsy();
  });

  it("does not let a comma-bearing alias reach into the commentary", () => {
    // The widened search is only for a name that spans the boundary itself,
    // and it still has to *start* before it. A venue named in the note is
    // commentary, exactly as before.
    const withComma: ParseLocation[] = [
      ...LOCATIONS,
      { id: "l-dc", name: "Union Station", locationAliases: [{ value: "Washington, D.C." }] },
    ];
    const result = parse("Coffee with Sarah, then Washington, D.C.", CONTACTS, withComma);
    expect(result.place).toBeNull();
    expect(result.notes).toBe("then Washington, D.C.");
  });

  it("reports the words that were typed, not the tidy name", () => {
    // `Interaction.location` keeps the wording used at the time; the canonical
    // name lives on the place. Handing back the tidy one would have rewritten
    // the label on the way through the confirm step.
    const result = parse("Coffee at   northside   cafe", CONTACTS, LOCATIONS);
    expect(result.place?.location?.id).toBe("l-north");
    expect(result.place?.matchedText).toBe("northside   cafe");
  });
});

describe("where the venue stops, and what it is not", () => {
  it("ends the venue at a participant it has never seen", () => {
    // Bob is not a contact, so no mask marks where he starts. Without a second
    // delimiter the venue swallowed him — proposing "Northside Cafe with Bob"
    // as a place and losing Bob entirely.
    const result = parse("Coffee at Northside Cafe with Bob");

    expect(result.place?.matchedText).toBe("Northside Cafe");
    expect(result.unknownNames).toEqual(["Bob"]);
  });

  it("keeps 'and' inside a venue name, since it is usually part of one", () => {
    // "Bar and Grill" is a place, not a guest list. "and" is deliberately not a
    // delimiter, and the cost is only a proposal you can edit.
    const result = parse("Dinner at The Bar and Grill");
    expect(result.place?.matchedText).toBe("The Bar and Grill");
  });

  it("does not let a place named after a type steal that type", () => {
    // Somebody who records a venue called "Coffee" should still be able to log
    // "Coffee with Sarah" and get the interaction type.
    const named = [{ id: "l-coffee", name: "Coffee" }];
    const result = parse("Coffee with Sarah", CONTACTS, named);

    expect(result.type?.id).toBe("t-coffee");
    expect(result.place).toBeNull();
  });

  it("matches that same place when the line actually says where", () => {
    const named = [{ id: "l-coffee", name: "Coffee" }];
    const result = parse("Meal with Sarah at Coffee", CONTACTS, named);

    expect(result.place?.location?.id).toBe("l-coffee");
    expect(result.type?.id).toBe("t-meal");
  });
});

describe("more than one 'at' in a line", () => {
  it("looks past a preposition the date reader left behind", () => {
    // Chrono takes "noon" and leaves its "at". Committing to that first cue
    // rejected the line and never reached the real venue — putting "Northside"
    // and "Cafe" back in front of you as people to create.
    const result = parse("Coffee at noon with Sarah at Northside Cafe");

    expect(result.place?.matchedText).toBe("Northside Cafe");
    expect(result.unknownNames).toEqual([]);
    expect(result.contacts.map((m) => m.contact.id)).toEqual(["sarah"]);
  });

  it("takes the first cue that names somewhere, not merely the first cue", () => {
    const result = parse("Dinner at 7pm at The Alamo");
    expect(result.place?.matchedText).toBe("The Alamo");
  });

  it("still finds nothing when no cue names a venue", () => {
    expect(parse("Coffee at noon at home").place).toBeNull();
  });
});

describe("dates far from the server's clock", () => {
  const read = (input: string, timeZone: string, now: string) => {
    const date = quickParse(input, {
      contacts: [],
      types: [],
      locations: [],
      now: new Date(now),
      timeZone,
    }).date;
    return date && `${date.month}-${date.day}`;
  };

  it.each([
    ["coffee on Dec 25", "12-25"],
    ["coffee today", "12-31"],
    ["coffee yesterday", "12-30"],
    ["coffee on Monday", "12-28"],
  ])("reads %j as the day named, a day ahead of the server", (input, expected) => {
    // 9am on Thursday 31 December in Auckland, still the 30th in UTC.
    expect(read(input, "Pacific/Auckland", "2026-12-30T20:00:00Z")).toBe(expected);
  });

  it.each([
    ["coffee on Dec 25", "12-25"],
    ["coffee today", "12-30"],
    ["coffee yesterday", "12-29"],
  ])("reads %j as the day named, a day behind the server", (input, expected) => {
    // 9pm on the 30th in New York, already the 31st in UTC.
    expect(read(input, TZ, "2026-12-31T02:00:00Z")).toBe(expected);
  });
});
