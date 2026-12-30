import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNT, createContact, ensureSignedIn } from "./helpers";

/**
 * Holiday cards, end to end: building the list, starting a year, writing the
 * messages, and printing labels behind the password re-entry.
 *
 * The three projects share one account and one database, serially, so this
 * file never asserts a total it does not own. Every person it creates is
 * stamped, counts are compared before and after, and each label it prints is
 * marked printed before the test ends, so the next project's "every unprinted
 * card" sheet holds only that project's own two.
 */
test.describe.configure({ mode: "serial" });

const STAMP = `${process.env.E2E_RUN_ID ?? "local"}-${Date.now().toString(36)}`;
const project = () => test.info().project.name;

const ONE = () => `Cardholder One ${project()} ${STAMP}`;
const TWO = () => `Cardholder Two ${project()} ${STAMP}`;
const STREET_ONE = () => `11 Holly Lane ${STAMP}`;
const STREET_TWO = () => `22 Ivy Court ${STAMP}`;
const TYPE = "Happy Hanukkah";
const MESSAGE = () => `Wishing you a bright season, from ${project()} ${STAMP}`;
const NOTE = () => `So good to see you this summer ${STAMP}`;
const FROM_LINE = () => `Love from the ${project()} household ${STAMP}`;

/** Sixty characters, and four address lines below it. */
const LONG_NAME =
  "Dr. Konstantinos Papadimitriou-Hargreaves and Family Members";
const NON_LATIN_NAME = "Ελένη Παπαδοπούλου and Nguyễn Thị Hương";

/** The radio title in card settings, and the face its name line loads. */
const FONTS = [
  { title: "Script", family: "Card Dancing Script", weight: 600 },
  { title: "Garamond", family: "Card EB Garamond", weight: 600 },
  { title: "Playfair", family: "Card Playfair Display", weight: 700 },
  { title: "Plain", family: null, weight: 700 },
] as const;

let YEAR = 0;

async function addAddress(
  page: Page,
  address: {
    line1: string;
    line2?: string;
    city: string;
    region?: string;
    postalCode?: string;
    country?: string;
  },
) {
  const section = page.locator("section").filter({ hasText: "Where they are" });
  await section.getByRole("button", { name: "Add an address" }).click();
  await section.getByLabel("Address", { exact: true }).fill(address.line1);
  if (address.line2)
    await section.getByLabel("Line 2 (optional)").fill(address.line2);
  await section.getByLabel("City").fill(address.city);
  if (address.region) await section.getByLabel("State").fill(address.region);
  if (address.postalCode)
    await section.getByLabel("Postal code").fill(address.postalCode);
  if (address.country)
    await section.getByLabel("Country").fill(address.country);
  await section.getByRole("button", { name: "Add", exact: true }).click();
  await expect(section.getByText(address.line1)).toBeVisible();
}

/** The profile's own action, which lands on the card list. */
async function addToCardListFromProfile(page: Page, url: string) {
  await page.goto(url);
  await page.getByRole("button", { name: "Contact actions" }).click();
  await page.getByRole("menuitem", { name: "Add to card list" }).click();
  await page.waitForURL(/\/cards\/recipients$/);
}

/**
 * A recipient row found by the stamped person on it rather than its envelope
 * name, which a test may change to one every project shares.
 */
function recipient(page: Page, person: string): Locator {
  return page
    .getByRole("list", { name: "Card list", exact: true })
    .getByRole("article")
    .filter({ hasText: `On this card: ${person}` });
}

/** Open a recipient's editor, apply the changes, and wait for the saved row. */
async function editRecipient(
  page: Page,
  person: string,
  changes: { envelopeName?: string; cardType?: string },
) {
  await page.goto("/cards/recipients");
  const row = recipient(page, person);
  await row.getByRole("button", { name: /^Edit / }).click();
  if (changes.envelopeName)
    await row.getByLabel("Envelope name").fill(changes.envelopeName);
  if (changes.cardType)
    await row
      .getByLabel("Usual card")
      .selectOption({ label: changes.cardType });
  // The first real option: the one address this person has.
  await row.getByLabel("Mailing address").selectOption({ index: 1 });
  await row.getByRole("button", { name: "Save", exact: true }).click();
  await expect(row.getByText("Address on file")).toBeVisible();
  if (changes.envelopeName) {
    await expect(
      row.getByRole("heading", { name: changes.envelopeName, exact: true }),
    ).toBeVisible();
  }
}

/** The year the card pages default to, read off the heading rather than the test's clock. */
async function currentYear(page: Page): Promise<number> {
  await page.goto("/cards");
  const heading = page.getByRole("heading", {
    name: /^Holiday cards \d{4}$/,
    level: 2,
  });
  await expect(heading).toBeVisible();
  return Number((await heading.textContent())!.match(/\d{4}/)![0]);
}

/** Start the year, or bring in recipients added since; either way, wait for the confirmation. */
async function startYear(page: Page) {
  await page.goto(`/cards?year=${YEAR}`);
  await page
    .getByRole("button", {
      name: new RegExp(`^(Start|Add new recipients to) ${YEAR}$`),
    })
    .click();
  await expect(page.getByText(`Cards are ready for ${YEAR}.`)).toBeVisible();
}

/** The summary's count for one card type, 0 while the type has no cards this year. */
async function typeCount(page: Page, label: string): Promise<number> {
  const item = page
    .getByRole("list", { name: "Cards by type" })
    .getByRole("listitem")
    .filter({ hasText: label });
  if ((await item.count()) === 0) return 0;
  return Number((await item.textContent())!.match(/(\d+)\s*$/)![1]);
}

/** One of the summary's three figures; reads "Labels printed 2" in the markup. */
async function stat(page: Page, label: string): Promise<number> {
  const text = await page.getByText(new RegExp(`^${label} \\d+`)).textContent();
  return Number(text!.match(/(\d+)\s*$/)![1]);
}

/** Open a card's row: a closed one shows only what is left to do. */
async function openCard(card: Locator) {
  const toggle = card.getByRole("heading").getByRole("button");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

/** On the label page: enter the password if the re-entry window is not open. */
async function passLabelGate(page: Page) {
  await expect(
    page.getByRole("heading", { name: `Labels for ${YEAR}`, level: 2 }),
  ).toBeVisible();
  const gate = page.getByRole("button", { name: "Show labels" });
  if (await gate.isVisible()) {
    await page.getByLabel("Password", { exact: true }).fill(ACCOUNT.password);
    await gate.click();
    await expect(gate).toHaveCount(0);
  }
}

/** Open one card's label from the year view, through its own Print label link. */
async function openOneLabel(
  page: Page,
  envelopeName: string,
): Promise<Locator> {
  await page.goto(`/cards?year=${YEAR}`);
  // Every project prints a card with this same name. Cards sharing a name
  // keep the order their recipients were added, so this project's is last.
  const card = page
    .getByRole("article", { name: envelopeName, exact: true })
    .last();
  await openCard(card);
  await card
    .getByRole("link", {
      name: new RegExp(
        `^(Print|Reprint) label for ${escapeRegExp(envelopeName)}$`,
      ),
    })
    .click();
  await page.waitForURL(/\/labels\?cards=/);
  await passLabelGate(page);
  const label = page.getByRole("region", {
    name: `Label for ${envelopeName}`,
    exact: true,
  });
  await expect(label).toBeVisible();
  return label;
}

async function markPrinted(page: Page) {
  await page.getByRole("button", { name: "Mark these as printed" }).click();
  await expect(page.getByText(/^Marked \d+ labels? as printed$/)).toBeVisible();
  await page.waitForURL(new RegExp(`/cards\\?year=${YEAR}$`));
}

/** Choose a label font in card settings and save it. */
async function chooseFont(page: Page, title: string) {
  await page.goto("/cards/settings");
  await page.getByRole("radio", { name: title, exact: true }).check();
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
}

/**
 * Whether a face of this family and weight has actually loaded. Not
 * `document.fonts.check()`, which also answers true when no declared face
 * matches at all.
 */
async function faceLoaded(
  page: Page,
  family: string,
  weight: number,
): Promise<boolean> {
  return page.evaluate(
    async ([wanted, w]) => {
      await document.fonts.ready;
      return [...document.fonts].some(
        (face) =>
          face.family.replace(/^["']|["']$/g, "") === wanted &&
          face.weight === String(w) &&
          face.status === "loaded",
      );
    },
    [family, weight] as const,
  );
}

async function fitsOnOneLabel(label: Locator): Promise<boolean> {
  return label.evaluate(
    (el) =>
      el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth,
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("people with addresses go on the card list, from a profile and from the picker", async ({
  page,
}) => {
  await ensureSignedIn(page);
  YEAR = await currentYear(page);

  const one = await createContact(page, ONE());
  await addAddress(page, {
    line1: STREET_ONE(),
    city: "Falls Church",
    region: "VA",
    postalCode: "22046",
  });
  await addToCardListFromProfile(page, one);
  await expect(recipient(page, ONE())).toBeVisible();

  await createContact(page, TWO());
  await addAddress(page, {
    line1: STREET_TWO(),
    city: "Arlington",
    region: "VA",
    postalCode: "22201",
  });

  await page.goto("/cards/recipients");
  // The list comes first; an empty one opens the adding part by itself.
  const adding = page.getByRole("button", { name: "Add to the list" });
  if (await adding.isVisible()) await adding.click();
  const add = page.getByRole("region", { name: "Add people" });
  await add.getByLabel("Search people").fill(TWO());
  await add.getByRole("button", { name: TWO() }).click();
  await add.getByLabel("Usual card").selectOption({ label: TYPE });
  await add.getByRole("button", { name: "Add to card list" }).click();
  await expect(page.getByText("Added to your card list")).toBeVisible();
  await expect(recipient(page, TWO())).toBeVisible();

  await editRecipient(page, ONE(), { cardType: TYPE });
  await editRecipient(page, TWO(), {});
});

test("starting the year gives each a card and counts them by type", async ({
  page,
}) => {
  await ensureSignedIn(page);
  await page.goto(`/cards?year=${YEAR}`);
  const before = await typeCount(page, TYPE);

  await startYear(page);

  await expect.poll(() => typeCount(page, TYPE)).toBe(before + 2);
  await expect(page.getByText(/^\d+ on list$/)).toBeVisible();
  const cards = page.getByRole("list", { name: "Cards", exact: true });
  await expect(
    cards.getByRole("article", { name: ONE(), exact: true }),
  ).toBeVisible();
  await expect(
    cards.getByRole("article", { name: TWO(), exact: true }),
  ).toBeVisible();

  // Running it again creates nothing twice.
  await startYear(page);
  await expect.poll(() => typeCount(page, TYPE)).toBe(before + 2);
});

test("a standard message and a personal note survive a reload", async ({
  page,
}) => {
  await ensureSignedIn(page);

  await page.goto(`/cards/messages?year=${YEAR}`);
  const editor = page.getByRole("region", { name: TYPE, exact: true });
  await editor.getByLabel(`${TYPE} message for ${YEAR}`).fill(MESSAGE());
  await editor.getByRole("button", { name: "Save message" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(editor.getByLabel(`${TYPE} message for ${YEAR}`)).toHaveValue(
    MESSAGE(),
  );

  await page.goto(`/cards?year=${YEAR}`);
  const card = page.getByRole("article", { name: ONE(), exact: true });
  // Closed, the note is out of the way; closing again keeps what was typed.
  await expect(card.getByLabel("Personal note")).toBeHidden();
  await openCard(card);
  // One box: opening a card once drew the note twice.
  await expect(card.getByLabel("Personal note")).toHaveCount(1);
  await card.getByLabel("Personal note").fill(NOTE());
  await card.getByRole("heading").getByRole("button").click();
  await expect(card.getByLabel("Personal note")).toBeHidden();
  await openCard(card);
  await expect(card.getByLabel("Personal note")).toHaveValue(NOTE());
  await card.getByRole("button", { name: "Save note" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(
    page
      .getByRole("article", { name: ONE(), exact: true })
      .getByLabel("Personal note"),
  ).toHaveValue(NOTE());

  // This card's own from line, in place of the account's.
  const fromCard = page.getByRole("article", { name: ONE(), exact: true });
  await openCard(fromCard);
  await fromCard.getByLabel("From line").fill(FROM_LINE());
  await fromCard.getByRole("button", { name: "Save from line" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(
    page
      .getByRole("article", { name: ONE(), exact: true })
      .getByLabel("From line"),
  ).toHaveValue(FROM_LINE());
});

test("the label page asks for the password first, is never cached, and marks labels printed", async ({
  page,
}) => {
  // The page's inline <style> and the bundled font files must pass the
  // Content-Security-Policy: collect every violation the browser reports.
  const consoleViolations: string[] = [];
  page.on("console", (message) => {
    if (
      /Content Security Policy|Content-Security-Policy/i.test(message.text())
    ) {
      consoleViolations.push(message.text());
    }
  });
  await page.addInitScript(() => {
    const store = window as unknown as { __cspViolations: string[] };
    store.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      store.__cspViolations.push(
        `${event.violatedDirective} ${event.blockedURI}`,
      );
    });
  });
  await ensureSignedIn(page);
  await page.goto(`/cards?year=${YEAR}`);
  const printedBefore = await stat(page, "Labels printed");

  const response = await page.goto(`/cards/${YEAR}/labels`);
  expect(response?.headers()["cache-control"]).toContain("no-store");

  // Only the password form: no label, and no address anywhere in the
  // document, the serialised payload included.
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: /^Label for / })).toHaveCount(
    0,
  );
  const gated = await page.content();
  expect(gated).not.toContain(STREET_ONE());
  expect(gated).not.toContain(STREET_TWO());

  await page.getByLabel("Password", { exact: true }).fill(ACCOUNT.password);
  await page.getByRole("button", { name: "Show labels" }).click();

  const one = page.getByRole("region", {
    name: `Label for ${ONE()}`,
    exact: true,
  });
  const two = page.getByRole("region", {
    name: `Label for ${TWO()}`,
    exact: true,
  });
  await expect(one).toBeVisible();
  await expect(two).toBeVisible();
  await expect(one).toContainText(STREET_ONE());
  await expect(two).toContainText(STREET_TWO());
  await page.evaluate(() => document.fonts.ready);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __cspViolations: string[] }).__cspViolations,
    ),
  ).toEqual([]);
  expect(consoleViolations).toEqual([]);

  await markPrinted(page);

  // Earlier projects marked their own labels, so this sheet held exactly
  // these two; the floor still holds if a failed run left one behind.
  await expect
    .poll(() => stat(page, "Labels printed"))
    .toBeGreaterThanOrEqual(printedBefore + 2);
  for (const name of [ONE(), TWO()]) {
    const card = page.getByRole("article", { name, exact: true });
    await expect(card.getByText("Ready to send")).toBeVisible();
    await openCard(card);
    await expect(
      card.getByText("Label printed", { exact: true }),
    ).toBeVisible();
  }

  // Sent in one tap from the closed row, and taken back from the open one.
  const sent = page.getByRole("article", { name: ONE(), exact: true });
  await sent.getByRole("button", { name: `Mark sent: ${ONE()}` }).click();
  await expect(sent.getByText("Sent", { exact: true }).first()).toBeVisible();
  await sent.getByRole("button", { name: "Undo sent" }).click();
  await expect(sent.getByText("Ready to send")).toBeVisible();
});

test("the address warning opens the cards it is about", async ({ page }) => {
  await ensureSignedIn(page);
  const person = `No address ${project()} ${STAMP}`;
  const url = await createContact(page, person);
  await addToCardListFromProfile(page, url);
  await startYear(page);

  await page
    .getByRole("link", { name: /cards? (is|are) missing a mailing address$/ })
    .click();
  await page.waitForURL(/filter=missing/);
  const card = page.getByRole("article", { name: person, exact: true });
  await expect(card.getByText("Needs an address")).toBeVisible();
  await expect(
    page.getByRole("article", { name: ONE(), exact: true }),
  ).toHaveCount(0);
});

test("every label font loads, and a long name and four-line address stay on one label", async ({
  page,
}) => {
  await ensureSignedIn(page);
  const person = `Long label ${project()} ${STAMP}`;
  const url = await createContact(page, person);
  await addAddress(page, {
    line1: "77 Placeholder Boulevard, Building C",
    line2: "Suite 1410",
    city: "Silver Spring",
    region: "MD",
    postalCode: "20910",
    country: "United Kingdom",
  });
  await addToCardListFromProfile(page, url);
  expect(LONG_NAME).toHaveLength(60);
  await editRecipient(page, person, { envelopeName: LONG_NAME });
  await startYear(page);

  try {
    for (const font of FONTS) {
      await test.step(font.title, async () => {
        await chooseFont(page, font.title);

        const label = await openOneLabel(page, LONG_NAME);
        // Name, then four address lines: street, line 2, city line, country.
        for (const line of [
          LONG_NAME,
          "77 Placeholder Boulevard, Building C",
          "Suite 1410",
          "Silver Spring, MD 20910",
          "United Kingdom",
        ]) {
          await expect(label).toContainText(line);
        }
        if (font.family) {
          expect(
            await faceLoaded(page, font.family, font.weight),
            `${font.family} is loaded`,
          ).toBe(true);
        }
        expect(
          await fitsOnOneLabel(label),
          `the label fits in ${font.title}`,
        ).toBe(true);
      });
    }

    // Leave nothing unprinted for the next project's sheet.
    await markPrinted(page);
  } finally {
    // The account's default, whatever step failed.
    await chooseFont(page, "Script");
  }
});

test("a name the bundled fonts lack still prints whole on one label", async ({
  page,
}) => {
  await ensureSignedIn(page);
  const person = `Wide script ${project()} ${STAMP}`;
  const url = await createContact(page, person);
  await addAddress(page, {
    line1: "5 Linden Row",
    city: "Falls Church",
    region: "VA",
    postalCode: "22046",
  });
  await addToCardListFromProfile(page, url);
  await editRecipient(page, person, { envelopeName: NON_LATIN_NAME });
  await startYear(page);
  // Script is the widest name face and the default; set it rather than
  // inherit whatever an earlier test left.
  await chooseFont(page, "Script");

  const label = await openOneLabel(page, NON_LATIN_NAME);
  await expect(label.getByText(NON_LATIN_NAME, { exact: true })).toBeVisible();
  expect(await fitsOnOneLabel(label)).toBe(true);

  await markPrinted(page);
});
