import { expect, test, type Page } from "@playwright/test";
import { createContact, ensureSignedIn } from "./helpers";

const STAMP = `${process.env.E2E_RUN_ID ?? "local"}-${Date.now().toString(36)}`;

/**
 * Where Today sends you for everyone due: the widget on a phone, and on a wide
 * screen the list that takes its place.
 */
function reachOutLink(page: Page) {
  return (page.viewportSize()?.width ?? 0) >= 1280
    ? page
        .getByRole("navigation", { name: "Switch person" })
        .getByRole("link", { name: "Open the full list" })
    : page.getByTestId("widget-overdue").getByRole("link", { name: "See all" });
}

test("the follow-up hub connects cadence reminders and manual tasks", async ({
  page,
}) => {
  await ensureSignedIn(page);
  const person = `Followup ${test.info().project.name} ${STAMP}`;
  const taskTitle = `Send notes ${test.info().project.name} ${STAMP}`;

  // Someone with no cadence at all: they belong in People and must not appear
  // behind the due filter, which is the difference between filtering and
  // merely re-sorting.
  const noCadence = `Nocadence ${test.info().project.name} ${STAMP}`;
  await createContact(page, noCadence);

  await page.goto("/people/new");
  await page.getByLabel("First name").fill(person);
  await page
    .getByLabel("Remind me to reach out")
    .selectOption({ label: "Every 2 weeks" });
  await page.getByRole("button", { name: "Add person" }).click();

  // Backdate an interaction so the cadence is deterministically overdue.
  await page.getByRole("button", { name: "Log interaction" }).click();
  const interaction = page.getByRole("dialog");
  await interaction
    .getByRole("button", { name: "Coffee", exact: true })
    .click();
  for (let i = 0; i < 3; i++)
    await interaction.getByRole("button", { name: "−1 month" }).click();
  await interaction.getByLabel("Title").fill(`Old coffee ${STAMP}`);
  await interaction.getByRole("button", { name: "Log it" }).click();

  const tasks = page.locator("section").filter({ hasText: "Tasks" }).first();
  await tasks.getByRole("button", { name: "Add a task" }).click();
  await tasks.getByLabel("What do you need to do?").fill(taskTitle);
  await tasks.getByRole("button", { name: "Add", exact: true }).click();

  await page.goto("/");
  // "Time to reach out" leads to the filtered People list; the hub is reached
  // from the tasks widget. Two headings, two destinations, one link each.
  await expect(reachOutLink(page)).toBeVisible();
  await page.getByRole("link", { name: "All follow-ups" }).click();

  await expect(
    page.getByRole("heading", { name: "People to contact" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Things to do" }),
  ).toBeVisible();
  // The same person is linked twice here: once as someone to contact, and once
  // from their own task in the section below. Scope to the section being
  // asserted rather than matching the name across the whole page.
  const toContact = page.locator("#people-to-contact");
  await expect(toContact.getByRole("link", { name: new RegExp(person) })).toBeVisible();
  await expect(page.getByText(taskTitle)).toBeVisible();

  await toContact.getByRole("link", { name: new RegExp(person) }).click();
  await expect(
    page.getByRole("heading", { name: person, level: 2 }),
  ).toBeVisible();
  await page.goto("/tasks#things-to-do");
  // Editing replaces the whole row: the `li` carrying the title is swapped for
  // one carrying the form, so a locator filtered on that title stops matching
  // the moment the edit opens. Address the form from the page and re-resolve
  // the row afterwards, as edit-entries.spec.ts does.
  await page
    .locator("li")
    .filter({ hasText: taskTitle })
    .first()
    .getByRole("button", { name: "Edit task" })
    .click();
  await page.getByLabel("What do you need to do?").fill(`${taskTitle} today`);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(`${taskTitle} today`)).toBeVisible();
  await page
    .locator("li")
    .filter({ hasText: `${taskTitle} today` })
    .first()
    .getByRole("checkbox", { name: "Toggle done" })
    .click();

  // One tap in from the menu, which is the same five places on a phone and a
  // desktop; Playwright runs this spec in both.
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("link", { name: "Lists" })
    .click();
  await page.getByRole("link", { name: "Follow-ups" }).click();
  await expect(page.getByRole("heading", { name: "Follow-ups" })).toBeVisible();

  // "Time to reach out" leads to People filtered to who it was showing, not to
  // the whole list re-sorted. Asserted here rather than in contacts.spec.ts,
  // whose person is deliberately contacted again mid-suite.
  await page.goto("/");
  await reachOutLink(page).click();
  await expect(page).toHaveURL(/due=soon/);
  await expect(page.getByRole("link", { name: new RegExp(person) })).toBeVisible();
  await expect(page.getByRole("link", { name: new RegExp(noCadence) })).toHaveCount(0);

  // Every control edits the existing URLSearchParams. Exercise one of them to
  // guard the due filter against being dropped as other filters change.
  await page.getByRole("button", { name: "Favorites" }).click();
  await expect(page).toHaveURL(/due=soon/);
  await expect(page).toHaveURL(/favorites=1/);
});
