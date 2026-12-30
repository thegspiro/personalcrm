import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";
import { createContact, ensureSignedIn } from "./helpers";

/**
 * The dating module end to end: profile, dates, flags, pipeline, compare,
 * ending, and converting back to an ordinary contact.
 */
test.describe.configure({ mode: "serial" });

const STAMP = `${process.env.E2E_RUN_ID ?? "local"}-${Date.now().toString(36)}`;

function personName(): string {
  return `Dating ${test.info().project.name} ${STAMP}`;
}

let contactUrl = "";

test("mark someone as dating and fill in their profile", async ({ page }) => {
  await ensureSignedIn(page);
  contactUrl = await createContact(page, personName());

  // The dating sections only appear once they're flagged as romantic.
  await page.goto(`${contactUrl}/edit`);
  await page.getByText("Dating or interested").click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL(contactUrl);

  const dating = page
    .locator("section")
    .filter({ has: page.getByRole("button", { name: "End it" }).or(page.getByLabel("Private notes")) })
    .first();
  await expect(dating).toBeVisible();

  await dating.getByRole("button", { name: "Talking", exact: true }).click();
  await dating.getByLabel("Relationship style").fill("Monogamous");
  await dating.getByLabel("Private notes").fill("Funnier over text than in person.");

  // Two columns that existed in the schema from the first migration with no
  // control anywhere that wrote them, and nothing that displayed them.
  await dating.getByLabel("Quality time").check();
  await dating.getByRole("button", { name: "Add link" }).click();
  await dating.getByLabel("Link 1 label").fill("Hinge");
  await dating.getByLabel("Link 1 address").fill("https://hinge.co/example");

  await dating.getByRole("button", { name: "Save", exact: true }).click();

  await expect(dating.getByText("Monogamous")).toBeVisible();
  await expect(dating.getByText("Quality time")).toBeVisible();
  const link = dating.getByRole("link", { name: "Hinge" });
  await expect(link).toHaveAttribute("href", "https://hinge.co/example");
  await expect(link).toHaveAttribute("rel", /noopener/);

  // Reopening re-offers what was stored, rather than starting empty and
  // clearing it on the next unrelated save.
  await dating.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(dating.getByLabel("Link 1 address")).toHaveValue("https://hinge.co/example");
  await expect(dating.getByLabel("Quality time")).toBeChecked();
  await dating.getByRole("button", { name: "Cancel" }).click();
});

test("log three dates, one of them backdated into the middle", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(contactUrl);

  // Scope by the add button rather than the title: `hasText` is
  // case-insensitive, so "Dates" also matches the "Important dates" section.
  const dates = page
    .locator("section")
    .filter({ has: page.getByRole("button", { name: "Log a date" }) })
    .first();

  async function logDate(venue: string, monthsBack: number) {
    await dates.getByRole("button", { name: "Log a date" }).click();
    await dates.getByRole("button", { name: "Coffee", exact: true }).click();
    for (let i = 0; i < monthsBack; i++) {
      await dates.getByRole("button", { name: "−1 month" }).click();
    }
    await dates.getByLabel("Where").fill(venue);
    await dates.getByRole("button", { name: "Log it" }).click();
    await expect(dates.getByText(venue)).toBeVisible();
  }

  await logDate("Oldest Cafe", 3);
  await logDate("Newest Bar", 0);
  // Remembered late, but it happened in between the other two.
  await logDate("Middle Diner", 1);

  // Sequence follows when dates happened, not the order they were entered.
  await expect(dates.getByText("Date 1 — Oldest Cafe")).toBeVisible();
  await expect(dates.getByText("Date 2 — Middle Diner")).toBeVisible();
  await expect(dates.getByText("Date 3 — Newest Bar")).toBeVisible();
});

test("dates appear in the unified timeline", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(contactUrl);

  const timeline = page.locator("section").filter({ hasText: "Timeline" }).first();
  await expect(timeline.getByText(/Middle Diner/).first()).toBeVisible();
});

test("add green and red flags", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(contactUrl);

  const flags = page
    .locator("section")
    .filter({ has: page.getByRole("button", { name: "Add a flag" }) })
    .first();

  await flags.getByRole("button", { name: "Add a flag" }).click();
  await flags.getByRole("button", { name: "Green" }).click();
  await flags.getByLabel("What did you notice?").fill("Kind to waiters without thinking about it");
  await flags.getByRole("button", { name: "Add", exact: true }).click();
  await expect(flags.getByText("GREEN FLAGS")).toBeVisible();

  await flags.getByRole("button", { name: "Add a flag" }).click();
  await flags.getByRole("button", { name: "Red" }).click();
  await flags.getByLabel("What did you notice?").fill("Cancelled twice with an hour's notice");
  await flags.getByRole("button", { name: "Add", exact: true }).click();
  await expect(flags.getByText("RED FLAGS")).toBeVisible();
});

test("save something to do, then log the date it becomes", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(contactUrl);

  const plans = page
    .locator("section")
    .filter({ has: page.getByRole("button", { name: "Add something to do" }) })
    .first();

  await plans.getByRole("button", { name: "Add something to do" }).click();
  await plans.getByLabel("What do you want to do?").fill("Late showing at the Alamo");
  await plans.getByRole("button", { name: "Movie", exact: true }).click();
  await plans.getByLabel("Venue").fill("Alamo Drafthouse");
  await plans.getByLabel("Complete address").fill("Arlington");
  await plans.getByLabel("Preparation notes").fill("Book the back row before Friday.");
  await plans.getByRole("button", { name: "Save", exact: true }).click();

  await expect(plans.getByText("Late showing at the Alamo")).toBeVisible();
  await expect(plans.getByText("Alamo Drafthouse")).toBeVisible();

  // The date log offers it, prefills where it is, and closes it out on save.
  const dates = page
    .locator("section")
    .filter({ has: page.getByRole("button", { name: "Log a date" }) })
    .first();

  await dates.getByRole("button", { name: "Log a date" }).click();
  await dates.getByLabel("From a saved idea").selectOption({ label: "Late showing at the Alamo" });
  await expect(dates.getByLabel("Where")).toHaveValue("Alamo Drafthouse");
  await expect(dates.getByText("Book the back row before Friday.")).toBeVisible();
  await dates.getByRole("button", { name: "Movie", exact: true }).click();
  await dates.getByText("Yes", { exact: true }).click();
  await dates.getByLabel("Remember for next time").fill("Pick an earlier show so we can talk after.");
  await dates.getByRole("button", { name: "Log it" }).click();

  await expect(dates.getByText(/Alamo Drafthouse/).first()).toBeVisible();
  await expect(plans.getByText("Late showing at the Alamo")).toHaveCount(0);

  // A successful date can seed another plan, but only the selected logistics
  // cross over: the private retrospective never becomes Plan.notes.
  await dates.getByText("Past dates worth repeating").click();
  // Scoped to the repeat panel: the same reflection is deliberately shown twice
  // in this section — once on the date row as "Next time", and again here as
  // "Remember", where you choose which logistics to carry over.
  const repeat = dates.locator("details").filter({ hasText: "Past dates worth repeating" });
  await expect(repeat.getByText("Pick an earlier show so we can talk after.")).toBeVisible();
  await dates.getByRole("button", { name: "Plan this again" }).click();
  await expect(plans.getByText("Movie").first()).toBeVisible();
  await expect(plans.getByText("Pick an earlier show so we can talk after.")).toHaveCount(0);
});

test("the pipeline groups them by stage and can move them", async ({ page }) => {
  await ensureSignedIn(page);
  const name = personName();

  await page.goto("/dating");
  const card = page.locator("li").filter({ hasText: name }).first();
  await expect(card).toBeVisible();

  // Move them along; the section they sit in changes with them.
  await card.getByRole("combobox", { name: new RegExp(`Stage for ${name}`) }).selectOption({ label: "Dating" });
  await expect(page.getByRole("heading", { name: "Dating", level: 3 })).toBeVisible();
});

test("the dating page keeps date ideas saved for nobody in particular", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto("/dating");

  const plans = page
    .locator("section")
    .filter({ has: page.getByRole("button", { name: "Add something to do" }) })
    .first();

  await plans.getByRole("button", { name: "Add something to do" }).click();
  await plans.getByLabel("What do you want to do?").fill(`Kayak the Potomac ${STAMP}`);
  await plans.getByRole("button", { name: "Outdoors", exact: true }).click();
  await plans.getByLabel("Venue").fill("Key Bridge Boathouse");
  await plans.getByRole("button", { name: "Save", exact: true }).click();

  await expect(plans.getByText(`Kayak the Potomac ${STAMP}`)).toBeVisible();
  // Not saved against anyone, and the list says so.
  await expect(plans.getByText("Anyone").first()).toBeVisible();

  // The same row is on the general list, which is the point of generalising it.
  await page.goto("/ideas");
  await expect(page.getByText(`Kayak the Potomac ${STAMP}`)).toBeVisible();
});

test("a planned date moves from Coming up to a logged date", async ({ page }) => {
  await ensureSignedIn(page);
  const name = personName();
  const title = `Night market ${STAMP}`;
  await page.goto("/dating");

  const card = page.locator("li").filter({ has: page.getByLabel(`Stage for ${name}`) });
  await expect(card.getByText("Last date")).toBeVisible();
  await card.getByRole("button", { name: `Plan a date with ${name}` }).click();
  const planSheet = page.getByRole("dialog");
  await planSheet.getByLabel("What do you want to do?").fill(title);
  await planSheet.getByRole("button", { name: "Which day?" }).click();
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await planSheet.getByRole("button", { name: "Save plan" }).click();

  // It heads the page, carrying the note left after an earlier date.
  const upcoming = page.getByRole("region", { name: "Coming up" });
  const row = upcoming.getByRole("listitem").filter({ hasText: title });
  await expect(row).toBeVisible();
  await expect(row.getByText("You wanted to remember")).toBeVisible();
  await expect(card.getByText("Next date")).toBeVisible();

  await row.getByRole("button", { name: "Say how it went" }).click();
  const log = page.getByRole("dialog");
  await log.getByRole("radiogroup", { name: "How was it?" }).getByLabel("4 out of 5").click();
  await log.getByText("Yes", { exact: true }).click();
  await log.getByRole("button", { name: "Log date" }).click();

  await expect(upcoming.getByText(title)).toHaveCount(0);
  await expect(card.getByText("You'd do the last one again. Plan another?")).toBeVisible();
  // A date on their page, not only a hangout in the timeline.
  await page.goto(contactUrl);
  await expect(page.getByText(/^Date 5/)).toBeVisible();
});

test("a plan saved as a hangout keeps the choice to hide it", async ({ page }) => {
  await ensureSignedIn(page);
  const name = personName();
  const title = `Arcade ${STAMP}`;
  await page.goto("/dating");

  const card = page.locator("li").filter({ has: page.getByLabel(`Stage for ${name}`) });
  await card.getByRole("button", { name: `Plan a date with ${name}` }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("What do you want to do?").fill(title);
  await sheet.getByRole("button", { name: "Which day?" }).click();
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await sheet.getByRole("button", { name: "Save plan" }).click();

  const upcoming = page.getByRole("region", { name: "Coming up" });
  const row = upcoming.getByRole("listitem").filter({ hasText: title });
  await row.getByRole("button", { name: "Say how it went" }).click();
  await sheet.getByText("Change when, where or what you did").click();
  await sheet.getByLabel("Hide this behind the privacy lock").check();
  await sheet.getByRole("button", { name: /Save it as a hangout/ }).click();
  await expect(sheet).toHaveCount(0);
  await expect(upcoming.getByText(title)).toHaveCount(0);

  // Read from the database: nothing on screen marks a hidden interaction.
  const prisma = new PrismaClient();
  try {
    // Polled, so a slow save is waited for rather than read as a missing one.
    await expect
      .poll(async () => {
        const rows = await prisma.interaction.findMany({ where: { title } });
        return rows.map((outing) => outing.isPrivate);
      })
      .toEqual([true]);
    // A stray private row switches offline caching off for every later spec.
    await prisma.interaction.deleteMany({ where: { title } });
  } finally {
    await prisma.$disconnect();
  }
});

test("the patterns page says how many rated dates it still needs", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto("/dating");
  await page.getByRole("link", { name: "Patterns" }).click();
  await page.waitForURL(/\/dating\/patterns$/);
  await expect(page.getByRole("heading", { name: "What works for you" })).toBeVisible();
  await expect(page.getByText("Not enough rated dates yet")).toBeVisible();
});

test("compare sorts and opens a side-by-side", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto("/dating/compare");

  const table = page.locator("table").first();
  await expect(table).toBeVisible();
  await table.getByRole("button", { name: /Dates/ }).click();

  const rows = page.getByRole("checkbox");
  const count = await rows.count();
  test.skip(count < 2, "needs at least two people in the pipeline");

  await rows.nth(0).click();
  await rows.nth(1).click();
  await expect(page.getByRole("heading", { name: "Side by side" })).toBeVisible();
});

test("ending records the reason and the retrospective separately", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(contactUrl);

  const dating = page
    .locator("section")
    .filter({ has: page.getByRole("button", { name: "End it" }) })
    .first();
  await dating.getByRole("button", { name: "End it" }).click();

  await page.getByLabel("What happened?").fill("She's moving to Chicago.");
  await page.getByLabel("Looking back").fill("I waited too long to say what I wanted.");
  await page.getByRole("button", { name: "Record it" }).click();

  await expect(dating.getByText("Why it ended")).toBeVisible();
  await expect(dating.getByText("Looking back")).toBeVisible();
});

test("converting to a friend keeps the history", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(contactUrl);

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Just a friend" }).click();

  // The dating sections go, but everything logged is still there.
  // Target the section's own add button: `hasText` is case-insensitive, so
  // filtering sections on "Dates" would also match "Important dates".
  await expect(page.getByRole("button", { name: "Log a date" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add a flag" })).toHaveCount(0);
  // ...but things to do are not a dating section, so that one stays.
  await expect(page.getByRole("button", { name: "Add something to do" })).toHaveCount(1);
  const timeline = page.locator("section").filter({ hasText: "Timeline" }).first();
  await expect(timeline.getByText(/Middle Diner/).first()).toBeVisible();

  // And they've left the pipeline.
  await page.goto("/dating");
  await expect(page.getByText(personName())).toHaveCount(0);
});

test("the actions menu puts someone back in the pipeline", async ({ page }) => {
  await ensureSignedIn(page);
  // Picks up where the conversion above left off: they are an ordinary contact
  // again, which is the state the menu item is offered in.
  await page.goto(contactUrl);

  await page.getByRole("button", { name: "Contact actions" }).click();
  await page.getByRole("menuitem", { name: "Dating or interested" }).click();

  // The dating sections come back, and so does everything logged against them.
  await expect(page.getByRole("button", { name: "Log a date" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Add a flag" })).toHaveCount(1);

  // Already romantic, so the way in is gone — leaving is the dating section's
  // own control, and two controls for one flag would drift apart.
  await page.getByRole("button", { name: "Contact actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Dating or interested" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.goto("/dating");
  await expect(page.locator("li").filter({ hasText: personName() }).first()).toBeVisible();
});
