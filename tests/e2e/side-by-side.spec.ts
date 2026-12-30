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
