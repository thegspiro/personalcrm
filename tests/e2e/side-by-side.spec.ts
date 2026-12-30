import { expect, test, type Page } from "@playwright/test";
import { createContact, ensureSignedIn } from "./helpers";

/**
 * The person page as a place to work: people beside the person, and logging
 * and snoozing without leaving it.
 */
const STAMP = `${process.env.E2E_RUN_ID ?? "local"}-${Date.now().toString(36)}`;

/**
 * Someone overdue. The cadence counts from the last conversation, so an old
 * one, logged through the full form, is what makes a new person due.
 */
async function createOverdue(page: Page, firstName: string): Promise<string> {
  await page.goto("/people/new");
  await page.getByLabel("First name").fill(firstName);
  await page.getByLabel("Remind me to reach out").selectOption({ label: "Every 2 weeks" });
  await page.getByRole("button", { name: "Add person" }).click();
  await page.getByRole("heading", { name: firstName, level: 2 }).waitFor();
  const url = page.url();

  await page.getByRole("button", { name: "Log interaction" }).click();
  const sheet = page.getByRole("dialog");
  for (let i = 0; i < 3; i++) await sheet.getByRole("button", { name: "−1 month" }).click();
  await sheet.getByLabel("Title").fill("A while back");
  await sheet.getByRole("button", { name: "Log it" }).click();
  await expect(page.getByText(/Overdue by/)).toBeVisible();
  return url;
}

test("a quick log clears someone who was due, and undo puts them back", async ({ page }) => {
  await ensureSignedIn(page);
  await createOverdue(page, `Quick ${test.info().project.name} ${STAMP}`);

  const box = page.getByRole("form", { name: /^Quick log for/ });
  const note = box.getByLabel("Quick note");
  const submit = box.getByRole("button", { name: "Log now" });
  // An empty log would record a conversation nobody described.
  await expect(submit).toBeDisabled();

  await note.fill("Starting the new job on Monday");
  await box.getByRole("button", { name: "Call", exact: true }).click();
  await submit.click();

  await expect(box.getByText("Logged.")).toBeVisible();
  await expect(note).toHaveValue("");
  await expect(page.getByText("Starting the new job on Monday")).toBeVisible();
  await expect(page.getByText(/Spoke today/)).toBeVisible();
  await expect(page.getByText(/Overdue by/)).toHaveCount(0);

  await box.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText(/Overdue by/)).toBeVisible();
  // The words come back to the box rather than being lost with the entry.
  await expect(note).toHaveValue("Starting the new job on Monday");
});

test("snooze is one tap from the person", async ({ page }) => {
  await ensureSignedIn(page);
  await createOverdue(page, `Snooze ${test.info().project.name} ${STAMP}`);

  await page.getByRole("button", { name: "Snooze", exact: true }).click();
  await page.getByRole("menuitem", { name: "30 days" }).click();
  await expect(page.getByText("Snoozed 30 days")).toBeVisible();
  await expect(page.getByText(/Overdue by/)).toHaveCount(0);
});

test("the list beside a person switches between people and keeps a draft", async ({ page }) => {
  await ensureSignedIn(page);
  const project = test.info().project.name;
  const firstName = `Pane one ${project} ${STAMP}`;
  const secondName = `Pane two ${project} ${STAMP}`;
  const firstUrl = await createContact(page, firstName);
  await createContact(page, secondName);

  const pane = page.getByRole("navigation", { name: "Switch person" });
  if ((page.viewportSize()?.width ?? 0) < 1280) {
    // No room for two panes on a phone; the People page does this job there.
    await expect(pane).toBeHidden();
    return;
  }

  // Neither is due, so the list opens on everyone, with this person marked.
  await expect(pane.getByRole("link", { name: secondName })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.getByLabel("Quick note").fill("Half a thought");
  await pane.getByRole("link", { name: firstName }).click();
  await expect(page.getByRole("heading", { name: firstName, level: 2 })).toBeVisible();
  await expect(page).toHaveURL(firstUrl);
  await expect(page.getByLabel("Quick note")).toHaveValue("");

  await pane.getByRole("link", { name: secondName }).click();
  await expect(page.getByRole("heading", { name: secondName, level: 2 })).toBeVisible();
  await expect(page.getByLabel("Quick note")).toHaveValue("Half a thought");

  await pane.getByRole("button", { name: /^Due now/ }).click();
  await expect(pane.getByRole("link", { name: secondName })).toHaveCount(0);
});

test("the controls you use mid-conversation are thumb-sized on a phone", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) >= 1024, "compact beside a mouse, on purpose");
  await ensureSignedIn(page);
  await createOverdue(page, `Thumb ${test.info().project.name} ${STAMP}`);

  const box = page.getByRole("form", { name: /^Quick log for/ });
  await box.getByLabel("Quick note").fill("Checking the reach of a thumb");
  await box.getByRole("button", { name: "Text", exact: true }).click();

  const height = async (name: string) => {
    const bounds = await page.getByRole("button", { name, exact: true }).boundingBox();
    return Math.round(bounds?.height ?? 0);
  };
  for (const name of ["Log interaction", "Snooze", "Text", "Log now"]) {
    expect(await height(name), name).toBeGreaterThanOrEqual(44);
  }

  await box.getByRole("button", { name: "Log now" }).click();
  await expect(box.getByText("Logged.")).toBeVisible();
  expect(await height("Undo")).toBeGreaterThanOrEqual(44);
});

test("search in the list finds someone by what you wrote about them", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 1280, "phones search on the People page");
  await ensureSignedIn(page);
  const project = test.info().project.name;
  const name = `Searched ${project} ${STAMP}`;
  const word = `sourdough${STAMP.replace(/[^a-z0-9]/gi, "")}`;
  const url = await createContact(page, name);
  const facts = page.locator("section").filter({ hasText: "Things to know" }).first();
  await facts.getByRole("button", { name: /Add/ }).click();
  await facts.getByLabel("What should you remember?").fill(`Bakes ${word}`);
  await facts.getByRole("button", { name: "Add", exact: true }).click();
  await expect(facts.getByText(`Bakes ${word}`)).toBeVisible();

  await page.goto("/");
  const pane = page.getByRole("navigation", { name: "Switch person" });
  await pane.getByLabel("Find in list").fill(word);
  await expect(pane.getByText("1 match", { exact: true })).toBeVisible();
  await pane.getByRole("link", { name }).click();
  await expect(page).toHaveURL(url);

  await pane.getByLabel("Find in list").fill(`${word}nobody`);
  await expect(pane.getByText("Nobody matches.")).toBeVisible();
});

test("Today puts someone due in front of you and moves on once logged", async ({ page }) => {
  await ensureSignedIn(page);
  await createOverdue(page, `Today ${test.info().project.name} ${STAMP}`);

  await page.goto("/");
  const next = page.getByRole("region", { name: "Next up" });
  // Whoever is most overdue, which other specs' people may be. What matters is
  // that logging them brings on somebody else, and undo brings them back.
  const heading = next.getByRole("heading", { level: 3 });
  const first = (await heading.textContent())!;
  await next.getByLabel("Quick note").fill("Said hello from Today");
  await next.getByRole("button", { name: "Log now" }).click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Logged." })).toBeVisible();
  await expect(page.getByRole("heading", { level: 3, name: first, exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(heading).toHaveText(first);
  await expect(next.getByLabel("Quick note")).toHaveValue("Said hello from Today");
});

test("undo on Today gives the note back on the person's own page too", async ({ page }) => {
  await ensureSignedIn(page);
  await createOverdue(page, `Undo ${test.info().project.name} ${STAMP}`);

  await page.goto("/");
  const next = page.getByRole("region", { name: "Next up" });
  const link = next.getByRole("heading", { level: 3 }).getByRole("link");
  const name = (await link.textContent())!;
  const href = (await link.getAttribute("href"))!;
  await next.getByLabel("Quick note").fill("Words worth keeping");
  await next.getByRole("button", { name: "Log now" }).click();
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Logged." });
  await expect(toast).toBeVisible();
  // The toast comes up before the card moves on, and React reuses the card's
  // link for the next person: a click in between opens the wrong page.
  await expect(page.getByRole("heading", { level: 3, name, exact: true })).toHaveCount(0);

  // Through the app, not a reload, which would take the toast with it.
  await page.locator(`a[href="${href}"]:visible`).first().click();
  await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
  const note = page.getByRole("form", { name: /^Quick log for/ }).getByLabel("Quick note");
  await expect(note).toHaveValue("");

  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(note).toHaveValue("Words worth keeping");
});

test("the menu is the same five places, and Lists reaches the rest", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto("/");
  const menu = page.getByRole("navigation", { name: "Primary" });
  for (const name of ["Today", "People", "Calendar", "Lists"]) {
    await expect(menu.getByRole("link", { name, exact: true })).toBeVisible();
  }
  await menu.getByRole("link", { name: "Lists", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Lists", level: 2 })).toBeVisible();
  const lists = page.getByRole("main");
  for (const name of ["Follow-ups", "Timeline", "Gifts", "Cards", "Ideas", "Places", "Family", "Settings"]) {
    await expect(lists.getByRole("link", { name: new RegExp(`^${name}`) })).toBeVisible();
  }
});
