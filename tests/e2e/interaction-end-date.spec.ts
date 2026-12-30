import { expect, test, type Page } from "@playwright/test";
import { createContact, ensureSignedIn } from "./helpers";

/**
 * An interaction that runs past the day it starts.
 *
 * Walked end to end because the point of an end date is somewhere other than
 * where it is typed: it is entered on a log form and read back as a reminder
 * start. So this logs a trip that is still under way, checks that the person
 * reads as "together" rather than as last seen on the day it began, then takes
 * the end away again and checks the reading goes back.
 */
test.describe.configure({ mode: "serial" });

const STAMP = `${process.env.E2E_RUN_ID ?? "local"}-${Date.now().toString(36)}`;
const suffix = () => `${test.info().project.name}-${STAMP}`;
const PERSON = () => `Tamsin${suffix().replace(/[^a-z0-9]/gi, "")}`;
const TITLE = () => `Lake week ${suffix()}`;

/**
 * Five days out, as a date input's value. Far enough ahead to be a later day
 * than today in any timezone the account could be set to, and worked out once
 * so a run that crosses midnight still compares against the day it typed.
 */
const END_DAY = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);

function row(page: Page, title: string) {
  return page.locator("article").filter({ hasText: title }).first();
}

let personUrl = "";

test("set up the person this trip is with", async ({ page }) => {
  await ensureSignedIn(page);
  personUrl = await createContact(page, PERSON());
});

test("quick add offers an end date and saves it", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto("/");

  await page.getByLabel("Describe what happened").fill(`trip with ${PERSON()}`);
  await page.getByRole("button", { name: "Read" }).click();

  const form = page.locator("form").filter({ hasText: "From " }).first();
  await expect(form).toBeVisible();
  // Nothing in the line gave a range, so nothing is assumed.
  await expect(form.getByLabel("Ends (optional)")).toHaveValue("");

  await form.getByLabel("What").fill(TITLE());
  await form.getByLabel("Ends (optional)").fill(END_DAY);
  await form.getByRole("button", { name: "Log it" }).click();
  await expect(page.getByText("Logged", { exact: true })).toBeVisible();
});

test("the timeline shows when it runs until", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto("/timeline");

  await expect(row(page, TITLE())).toBeVisible();
  await expect(row(page, TITLE()).getByText(/^until /)).toBeVisible();
});

test("the person reads as together while the trip is under way", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto(personUrl);

  await expect(page.getByText(/Together until /).first()).toBeVisible();
  await expect(page.getByText("Spoke today")).toHaveCount(0);
});

test("the edit form carries the end date and can take it away", async ({ page }) => {
  await ensureSignedIn(page);
  await page.goto("/timeline");

  await row(page, TITLE()).getByRole("button", { name: `Edit ${TITLE()}` }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByLabel("Ends (optional)")).toHaveValue(END_DAY);

  await sheet.getByLabel("Ends (optional)").fill("");
  await sheet.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Saved")).toBeVisible();

  await expect(row(page, TITLE()).getByText(/^until /)).toHaveCount(0);

  // Back to counting from the day it happened.
  await page.goto(personUrl);
  await expect(page.getByText("Spoke today").first()).toBeVisible();
  await expect(page.getByText(/Together until /)).toHaveCount(0);
});
