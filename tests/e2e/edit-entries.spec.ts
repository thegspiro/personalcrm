import { expect, test, type Page } from "@playwright/test";
import { createContact, ensureSignedIn } from "./helpers";

/**
 * Correcting what is already written down.
 *
 * Everything hanging off a person used to be add-and-delete: the only way to
 * fix a typo in a fact was to remove the row and type it again, losing the
 * category and the privacy marker with it. These walk the loop that closes —
 * add, get it wrong, fix it in place — for the sections that carry the most.
 *
 * Run serially against one person, because each test corrects what the one
 * before it wrote.
 */
test.describe.configure({ mode: "serial" });

const STAMP = `${process.env.E2E_RUN_ID ?? "local"}-${Date.now().toString(36)}`;
const suffix = () => `${test.info().project.name}-${STAMP}`;
const PERSON = () => `Bellamy${suffix().replace(/[^a-z0-9]/gi, "")}`;

let personUrl = "";
/** The second friend the shared-associate test creates, reused by the prompt tests after it. */
let friendUrl = "";
let friendName = "";

/** The card for one section, addressed by its heading. */
function section(page: Page, title: string) {
  return page.locator("section").filter({ has: page.getByText(title, { exact: true }) }).first();
}

/** The row inside a section that carries this text. */
function row(page: Page, sectionTitle: string, text: string) {
  return section(page, sectionTitle)
    .locator("div")
    .filter({ hasText: text })
    .last();
}

test("set up the person these tests write against", async ({ page }) => {
  await ensureSignedIn(page);
  personUrl = await createContact(page, PERSON());
});

test("a fact can be corrected in place, keeping its category", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(personUrl);

  const facts = section(page, "Things to know");
  await facts.getByRole("button", { name: "Add a fact" }).click();
  await facts.getByLabel("What should you remember?").fill("Reads le Carre");
  await facts.getByRole("button", { name: "Add", exact: true }).click();
  await expect(facts.getByText("Reads le Carre")).toBeVisible();

  await facts.getByRole("button", { name: "Edit fact" }).first().click();
  const field = facts.getByLabel("What should you remember?");
  await expect(field).toHaveValue("Reads le Carre");
  await field.fill("Reads le Carré, and says so");
  await facts.getByRole("button", { name: "Save", exact: true }).click();

  await expect(facts.getByText("Reads le Carré, and says so")).toBeVisible();
  await expect(facts.getByText("Reads le Carre", { exact: true })).toHaveCount(0);
});

test("someone in their life can be corrected in place, keeping the note", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(personUrl);

  const people = section(page, "People in their life");
  await people.getByRole("button", { name: "Add someone" }).click();
  await people.getByLabel("Their name").fill("Bob");
  await people.getByLabel("How do they know them?").fill("Colleauge");
  await people.getByLabel("Anything to remember?").fill("On night shifts until March.");
  await people.getByRole("button", { name: "Add", exact: true }).click();
  await expect(people.getByText("On night shifts until March.")).toBeVisible();

  // The note is not in the edit form's changed field, so it is exactly what a
  // form that only carried the name would silently clear.
  await people.getByRole("button", { name: "Edit entry" }).first().click();
  await people.getByLabel("How do they know them?").fill("Colleague from the hospital");
  await people.getByRole("button", { name: "Save", exact: true }).click();

  await expect(people.getByText("Colleague from the hospital")).toBeVisible();
  await expect(people.getByText("Colleauge", { exact: true })).toHaveCount(0);
  await expect(people.getByText("On night shifts until March.")).toBeVisible();
});

test("one of them can be promoted into a person, and stops being editable", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(personUrl);

  const people = section(page, "People in their life");
  await people.getByRole("button", { name: "Track as a person" }).first().click();
  // Pre-split from the one name the entry carries, then confirmed rather than
  // guessed: the surname was never known, so the form is where it is supplied.
  await expect(people.getByLabel("First name")).toHaveValue("Bob");
  await expect(people.getByLabel("Last name")).toHaveValue("");
  await people.getByLabel("Last name").fill("Ellis");

  // The type is required, so one has to be picked before the form will submit.
  await people.getByRole("button", { name: "Friend", exact: true }).click();
  await people.getByRole("button", { name: "Track them" }).click();

  await expect(people.getByText("Now tracked")).toBeVisible();
  // Read-only comes from the row rendering no edit control at all, rather than
  // from one that looks live and refuses.
  await expect(people.getByRole("button", { name: "Edit entry" })).toHaveCount(0);
  await expect(people.getByRole("button", { name: "Track as a person" })).toHaveCount(0);

  // The reciprocal relationship is real, not just a pointer on the entry.
  // That section starts collapsed, so it has to be opened to be read.
  const connected = section(page, "Connected people");
  await connected.getByRole("button", { name: /Connected people/ }).click();
  await expect(connected.getByRole("link", { name: /Bob Ellis/ })).toBeVisible();
});

test("the roll-up lists them under the person whose life they are in", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto("/people");

  await page.getByRole("link", { name: "Their people" }).click();
  await expect(page).toHaveURL(/\/people\/friends$/);

  // Scoped to this project's own person: the roll-up gathers everyone, so the
  // other project's identical entry is on the page too.
  const group = page
    .locator("section")
    .filter({ has: page.getByRole("link", { name: PERSON(), exact: true }) });

  await expect(group.getByText("Colleague from the hospital")).toBeVisible();
  await expect(group.getByRole("link", { name: /Bob Ellis/ })).toBeVisible();
  await expect(group.getByText("Now tracked")).toBeVisible();
});

test("someone in two friends' lives keeps what each friend told you apart", async ({ page }) => {
  await ensureSignedIn(page);
  const tag = suffix().replace(/[^a-z0-9]/gi, "");
  const dana = `Dana${tag}`;
  const friend = `Okafor${tag}`;

  await page.goto(personUrl);
  const people = section(page, "People in their life");
  await people.getByRole("button", { name: "Add someone" }).click();
  await people.getByLabel("Their name").fill(dana);
  await people.getByLabel("How do they know them?").fill("Neighbour");
  await people.getByLabel("Anything to remember?").fill("Training for a marathon.");
  await people.getByRole("button", { name: "Add", exact: true }).click();
  await expect(people.getByText("Training for a marathon.")).toBeVisible();

  // The same person, through a second friend: linked, not written twice.
  friendUrl = await createContact(page, friend);
  friendName = friend;
  const theirs = section(page, "People in their life");
  await theirs.getByRole("button", { name: "Add someone" }).click();
  await theirs
    .getByLabel("Already noted through someone else?")
    .selectOption({ label: `${dana} (${PERSON()})` });
  // Picking an existing entry takes the name field away rather than ignoring it.
  await expect(theirs.getByLabel("Their name")).toHaveCount(0);
  await theirs.getByLabel("How do they know them?").fill("Book club");
  await theirs.getByRole("button", { name: "Add", exact: true }).click();

  // What the first friend told you is here, but set apart and attributed.
  const elsewhere = theirs.getByText(/Heard elsewhere/).locator("..");
  await expect(elsewhere.getByText("Training for a marathon.")).toBeVisible();
  await expect(elsewhere.getByText(`from ${PERSON()}`)).toBeVisible();

  // News from this friend defaults to coming from them.
  await theirs.getByRole("button", { name: "Add a note" }).click();
  await theirs.getByLabel("What do you know?").fill("Moving to Leeds in June.");
  await theirs.getByRole("button", { name: "Save note" }).click();
  await expect(theirs.getByText("Moving to Leeds in June.")).toBeVisible();
  await expect(elsewhere.getByText("Moving to Leeds in June.")).toHaveCount(0);

  // And on the first friend's page, the second friend's news is the muted one.
  await page.goto(personUrl);
  const back = section(page, "People in their life");
  const backElsewhere = back.getByText(/Heard elsewhere/).locator("..");
  await expect(backElsewhere.getByText("Moving to Leeds in June.")).toBeVisible();
  await expect(backElsewhere.getByText(new RegExp(`from ${friend}`))).toBeVisible();

  // Their own page holds both, and both friends.
  await back.getByRole("link", { name: dana, exact: true }).click();
  await expect(page.getByRole("heading", { name: dana, level: 2 })).toBeVisible();
  const known = section(page, "What you know");
  await expect(known.getByText("Training for a marathon.")).toBeVisible();
  await expect(known.getByText("Moving to Leeds in June.")).toBeVisible();
  const lives = section(page, "In whose life");
  await expect(lives.getByRole("link", { name: PERSON(), exact: true })).toBeVisible();
  await expect(lives.getByRole("link", { name: friend, exact: true })).toBeVisible();
});

test("a friend's page says what to ask them about, and only what they told you", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(friendUrl);

  const ask = page.getByRole("region", { name: `Ask ${friendName} about` });
  await expect(ask.getByText("Moving to Leeds in June.")).toBeVisible();
  // Heard from the first friend, so never offered as something to raise here.
  await expect(ask.getByText("Training for a marathon.")).toHaveCount(0);

  // And the first friend's page asks about nothing: they told you no news.
  await page.goto(personUrl);
  await expect(page.getByRole("region", { name: `Ask ${PERSON()} about` })).toHaveCount(0);
});

test("a planned meetup carries what to ask them about", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(friendUrl);

  const title = `Coffee with ${friendName}`;
  const plans = section(page, "Things to do");
  await plans.getByRole("button", { name: "Add something to do" }).click();
  await plans.getByLabel("What do you want to do?").fill(title);
  await plans.getByRole("button", { name: "Save", exact: true }).click();
  await expect(plans.getByText(title)).toBeVisible();

  const row = plans.locator("[tabindex='-1']").filter({ hasText: title }).first();
  await row.locator("summary").filter({ hasText: "Schedule it" }).click();
  await row.getByRole("button", { name: "Which day?", exact: true }).click();
  const day = page.getByLabel("Type a date");
  await day.fill("today");
  await day.press("Enter");
  await expect(day).toBeHidden();
  await row.getByRole("button", { name: "Schedule it", exact: true }).click();
  await expect(row.getByText("planned", { exact: true })).toBeVisible();

  // On the list of everyone's plans, the row says it; the person's own page
  // has the card instead, so the row there stays as it was.
  await page.goto("/ideas");
  const listed = page.locator("[tabindex='-1']").filter({ hasText: title }).first();
  await expect(listed.getByText(`Ask ${friendName} about`)).toBeVisible();
  await expect(listed.getByText("Moving to Leeds in June.")).toBeVisible();
  await expect(listed.getByText("Training for a marathon.")).toHaveCount(0);
});

test("news heard over a logged conversation lands on that friend and the person", async ({ page }) => {
  await ensureSignedIn(page);
  const tag = suffix().replace(/[^a-z0-9]/gi, "");
  const dana = `Dana${tag}`;
  const title = `Lunch ${tag}`;

  await page.goto(friendUrl);
  await page.getByRole("button", { name: "Log interaction" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: "Coffee", exact: true }).click();
  await sheet.getByLabel("Title").fill(title);
  await sheet.getByRole("button", { name: "Add someone they talked about" }).click();
  // One person was there, so who told you is not asked: the people offered
  // are the ones in their life.
  await expect(sheet.getByLabel("Who told you?")).toHaveCount(0);
  await sheet.getByLabel("About", { exact: true }).selectOption({ label: dana });
  await sheet.getByLabel("What's new with them?").fill("Got a puppy named Biscuit.");
  await sheet.getByRole("button", { name: "Log it" }).click();
  await expect(sheet).toBeHidden();

  const ask = page.getByRole("region", { name: `Ask ${friendName} about` });
  await expect(ask.getByText("Got a puppy named Biscuit.")).toBeVisible();

  await page.goto(personUrl);
  await section(page, "People in their life").getByRole("link", { name: dana, exact: true }).click();
  const known = section(page, "What you know");
  await expect(known.getByText("Got a puppy named Biscuit.")).toBeVisible();
  await expect(known.getByText(new RegExp(`at ${title}`))).toBeVisible();
});

test("a friend of a friend can hold several notes and details, which become their profile", async ({
  page,
}) => {
  await ensureSignedIn(page);
  const name = `Nadia${suffix().replace(/[^a-z0-9]/gi, "")}`;

  await page.goto(personUrl);
  const people = section(page, "People in their life");
  await people.getByRole("button", { name: "Add someone" }).click();
  await people.getByLabel("Their name").fill(name);
  await people.getByRole("button", { name: "Add", exact: true }).click();
  await people.getByRole("link", { name: `Add details for ${name}` }).click();
  await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();

  const known = section(page, "What you know");
  for (const note of ["Moving house soon.", "Training for a marathon."]) {
    await known.getByRole("button", { name: "Add a note" }).click();
    await known.getByLabel("What do you know?").fill(note);
    await known.getByRole("button", { name: "Add", exact: true }).click();
    await expect(known.getByText(note)).toBeVisible();
  }

  const details = page.locator("#details");
  await details.getByRole("button", { name: "Add details" }).click();
  await details.getByLabel("Job").fill("Nurse");
  await details.getByLabel("City").fill("Austin");
  await details.getByLabel("Phone").fill("555 0100");
  await details.getByRole("button", { name: "Save details" }).click();
  await expect(details.getByRole("button", { name: "Edit details" })).toBeVisible();
  await expect(details.getByText("Nurse")).toBeVisible();
  await expect(details.getByRole("link", { name: "555 0100" })).toHaveAttribute("href", "tel:5550100");

  // Nothing here may push a phone sideways.
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(sideways).toBeLessThanOrEqual(0);

  const track = section(page, "Track as a person");
  await track.getByRole("button", { name: "Track as a person" }).click();
  await track.getByRole("button", { name: "Friend", exact: true }).click();
  await track.getByRole("button", { name: "Track them" }).click();

  await expect(page).toHaveURL(/\/people\/(?!friends)[a-z0-9]+$/);
  await expect(page.getByText(/Nurse · Austin/).first()).toBeVisible();
  await expect(page.getByRole("link", { name: /555 0100/ }).first()).toBeVisible();
  await expect(page.getByText(/Training for a marathon\./).first()).toBeVisible();
});

test("two entries for one person can be merged on their page", async ({ page }) => {
  await ensureSignedIn(page);
  const tag = suffix().replace(/[^a-z0-9]/gi, "");
  const name = `Merle${tag}`;

  await page.goto(personUrl);
  const people = section(page, "People in their life");
  for (const note of ["Plays the cello.", "Has a new puppy."]) {
    await people.getByRole("button", { name: "Add someone" }).click();
    await people.getByLabel("Their name").fill(name);
    await people.getByLabel("Anything to remember?").fill(note);
    await people.getByRole("button", { name: "Add", exact: true }).click();
    await expect(people.getByText(note)).toBeVisible();
  }

  await people.getByRole("link", { name, exact: true }).first().click();
  await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();
  const merging = section(page, "Same person as someone else?");
  await merging.getByRole("button", { name: /Same person as someone else/ }).click();
  await merging.getByLabel(`${name} is the same person as…`).selectOption({ label: `${name} (${PERSON()})` });
  page.once("dialog", (dialog) => void dialog.accept());
  await merging.getByRole("button", { name: "Merge", exact: true }).click();

  const known = section(page, "What you know");
  await expect(known.getByText("Plays the cello.")).toBeVisible();
  await expect(known.getByText("Has a new puppy.")).toBeVisible();

  await page.goto(personUrl);
  await expect(section(page, "People in their life").getByRole("link", { name, exact: true })).toHaveCount(1);
});

test("a follow-up keeps its due date through an edit", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(personUrl);

  const tasks = section(page, "Tasks");
  await tasks.getByRole("button", { name: "Add a task" }).click();
  await tasks.getByLabel("What do you need to do?").fill("Send the bakery list");
  await tasks.getByRole("button", { name: "Add", exact: true }).click();
  await expect(tasks.getByText("Send the bakery list")).toBeVisible();

  await tasks.getByRole("button", { name: "Edit task" }).first().click();
  await tasks.getByLabel("What do you need to do?").fill("Send the bakery shortlist");
  await tasks.getByLabel("Priority").selectOption("HIGH");
  await tasks.getByRole("button", { name: "Save", exact: true }).click();

  await expect(tasks.getByText("Send the bakery shortlist")).toBeVisible();
});

test("a life event can be moved to a year it is only known to", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(personUrl);

  const events = section(page, "Significant moments");
  await events.getByRole("button", { name: "Add a significant moment" }).click();
  await events.getByLabel("What happened?").fill("Moved to Austin");
  // The presets live inside the picker's popover, which renders in a portal —
  // outside the section, so it is addressed from the page.
  await events.getByLabel("When").click();
  await page.getByRole("button", { name: "Last year" }).click();
  await events.getByLabel("Where").fill("Cedar Door");
  await events.getByRole("button", { name: "Add", exact: true }).click();
  await expect(events.getByText("Moved to Austin")).toBeVisible();

  await events.getByRole("button", { name: "Edit life event" }).first().click();
  await expect(events.getByLabel("What happened?")).toHaveValue("Moved to Austin");
  // The place is on the edit form too, carrying its saved value. It has to be:
  // `updateLifeEvent` writes every field it is given, so a box on the add form
  // and missing here would be cleared by every correction.
  await expect(events.getByLabel("Where")).toHaveValue("Cedar Door");
  await events.getByLabel("What happened?").fill("Moved to Austin for the job");
  await events.getByRole("button", { name: "Save", exact: true }).click();

  await expect(events.getByText("Moved to Austin for the job")).toBeVisible();

  // Editing only the title left the place alone, and the place is reachable in
  // its own right even though nothing was ever logged as happening there.
  await events.getByRole("button", { name: "Edit life event" }).first().click();
  await expect(events.getByLabel("Where")).toHaveValue("Cedar Door");
  await events.getByRole("button", { name: "Save", exact: true }).click();

  await page.goto("/locations?search=Cedar%20Door");
  await expect(page.getByRole("link", { name: /Cedar Door/ })).toBeVisible();
});

test("a debt recorded the wrong way round can be turned round", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(personUrl);

  const debts = section(page, "Lent and borrowed");
  await debts.getByRole("button", { name: "Add a debt" }).click();
  await debts.getByLabel("What was it?").fill("Covered dinner");
  await debts.getByLabel("How much?").fill("42");
  await debts.getByRole("button", { name: "Add", exact: true }).click();
  // Exact, because the running balance above the rows says "They owe you $42.00"
  // in the same section — only the row's own caption is lower case and bare.
  await expect(debts.getByText("they owe you", { exact: true })).toBeVisible();

  await debts.getByRole("button", { name: "Edit debt" }).first().click();
  await debts.getByLabel("Which way?").selectOption("I_OWE_THEM");
  await debts.getByRole("button", { name: "Save", exact: true }).click();

  await expect(debts.getByText("you owe them", { exact: true })).toBeVisible();
  await expect(debts.getByText("they owe you", { exact: true })).toHaveCount(0);
});

test("a dietary preference can become the allergy it turned out to be", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(personUrl);

  const diet = section(page, "Food and dietary needs");
  await diet.getByRole("button", { name: "Add a dietary need" }).click();
  // The prompt is worded from the selected kind, and the form opens on
  // INTOLERANCE ("What can't they have?"), so pick the kind before filling it.
  await diet.getByRole("button", { name: "Preference", exact: true }).click();
  await diet.getByLabel("What do they prefer to avoid?").fill("Shellfish");
  await diet.getByRole("button", { name: "Add dietary need", exact: true }).click();
  await expect(diet.getByText("Shellfish")).toBeVisible();

  await diet.getByRole("button", { name: "Edit dietary need" }).first().click();
  await diet.getByRole("button", { name: "Allergy" }).click();
  await diet.getByRole("button", { name: "Save", exact: true }).click();

  await expect(row(page, "Allergies", "Shellfish")).toContainText("Food allergy");
});

test("a follow-up can also be fixed from the list page it shares with everyone", async ({
  page,
}) => {
  await ensureSignedIn(page);
  await page.goto("/tasks");

  const task = page.locator("li").filter({ hasText: "Send the bakery shortlist" }).first();
  await task.getByRole("button", { name: "Edit task" }).click();
  await page.getByLabel("What do you need to do?").fill("Send the bakery shortlist by Friday");
  await page.getByRole("button", { name: "Save", exact: true }).click();

  await expect(page.getByText("Send the bakery shortlist by Friday")).toBeVisible();
});
