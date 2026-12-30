import { expect, test } from "@playwright/test";
import { createContact, ensureSignedIn } from "./helpers";

const STAMP = `${process.env.E2E_RUN_ID ?? "local"}-${Date.now().toString(36)}`;

test("a partner gets a card instead of reminders to reach out", async ({ page }) => {
  await ensureSignedIn(page);
  const name = `Partner ${test.info().project.name} ${STAMP}`;

  await page.goto("/people/new");
  await page.getByLabel("First name").fill(name);
  await page.getByLabel("Remind me to reach out").selectOption({ label: "Weekly" });
  await page.getByRole("button", { name: "Add person" }).click();
  await page.getByRole("heading", { name, level: 2 }).waitFor();
  await expect(page.getByRole("button", { name: "Snooze", exact: true })).toBeVisible();
  await expect(page.getByTestId("partner-card")).toHaveCount(0);

  await page.getByRole("button", { name: "Contact actions" }).click();
  await page.getByRole("menuitem", { name: "This is my partner" }).click();
  const card = page.getByTestId("partner-card");
  await expect(card).toBeVisible();
  await expect(page.getByRole("button", { name: "Snooze", exact: true })).toHaveCount(0);

  // An anniversary is asked for until there is one.
  await card.getByRole("button", { name: "Add your anniversary" }).click();
  await card.getByRole("button", { name: "When did it start?" }).click();
  await page.getByLabel("Type a date").fill("2019-06-15");
  await page.getByRole("button", { name: "Done" }).click();
  await card.getByRole("button", { name: "Save anniversary" }).click();
  await expect(card.getByText("Anniversary", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Add your anniversary" })).toHaveCount(0);

  // Save an outing, then give it a day: it moves from an idea to a plan.
  const outing = `Lanterns ${STAMP}`;
  await card.getByLabel(`An idea for going out with ${name}`).fill(outing);
  await card.getByRole("button", { name: "Add", exact: true }).click();
  const pick = card.getByRole("button", { name: `Pick a day for ${outing}` });
  await expect(pick).toBeVisible();
  if ((page.viewportSize()?.width ?? 0) < 1024) {
    expect((await pick.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  await pick.click();
  await expect(card.getByLabel("Remind me")).toHaveValue("day-before");
  await card.getByRole("button", { name: "Which day?" }).click();
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await card.getByRole("button", { name: "Save plan" }).click();
  await expect(pick).toHaveCount(0);
  await expect(card.getByText(outing)).toBeVisible();

  // The same card is on the home page, with the things to bring up.
  await page.goto("/");
  const home = page.getByTestId("partner-card").filter({ hasText: name });
  await expect(home.getByText(outing)).toBeVisible();
  await home.getByLabel(`Something to bring up with ${name}`).fill("The presentation");
  await home.getByRole("button", { name: "Add", exact: true }).last().click();
  await home.getByRole("button", { name: "Done bringing up The presentation" }).click();
  await expect(home.getByText("The presentation")).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);

  // Leave no partner behind for the specs that read the home page.
  await home.getByRole("link", { name: `Open ${name}` }).click();
  await page.getByRole("button", { name: "Contact actions" }).click();
  await page.getByRole("menuitem", { name: "Not my partner" }).click();
  await expect(page.getByTestId("partner-card")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Snooze", exact: true })).toBeVisible();
});

test("the edit form keeps the partner setting", async ({ page }) => {
  await ensureSignedIn(page);
  const url = await createContact(page, `Edited ${test.info().project.name} ${STAMP}`);
  await page.goto(`${url}/edit`);
  await page.getByRole("switch", { name: /^Partner/ }).click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByTestId("partner-card")).toBeVisible();

  await page.goto(`${url}/edit`);
  await expect(page.getByRole("switch", { name: /^Partner/ })).toBeChecked();
  await page.getByRole("switch", { name: /^Partner/ }).click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("button", { name: "Log interaction" })).toBeVisible();
  await expect(page.getByTestId("partner-card")).toHaveCount(0);
});
