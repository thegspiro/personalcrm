import { expect, test } from "@playwright/test";
import { createContact, ensureSignedIn } from "./helpers";

const STAMP = `${process.env.E2E_RUN_ID ?? "local"}-${Date.now().toString(36)}`;

/**
 * The Gifts page as a place to work: a gift goes from an idea to given without
 * opening its form, or the person's page.
 */
test("a gift is added, bought and given from the Gifts page, and a slip can be undone", async ({ page }) => {
  await ensureSignedIn(page);
  const project = test.info().project.name;
  const person = `Gifted ${project} ${STAMP}`;
  const gift = `Proofing basket ${project} ${STAMP}`;
  const personUrl = await createContact(page, person);

  await page.goto("/gifts");
  await page.getByRole("button", { name: "Add a gift" }).click();
  const form = page.getByRole("region", { name: "Add a gift" });
  // The list opens on twelve people; on a full account this one is further down.
  await form.getByLabel("Search people").fill(person);
  await form.getByRole("button", { name: person }).click();
  await form.getByLabel("What is it?").fill(gift);
  await form.getByLabel("Link").fill("https://www.example.com/basket");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toHaveCount(0);

  const toBuy = page.getByRole("region", { name: /^To buy/ });
  const ready = page.getByRole("region", { name: /^Ready to give/ });
  const given = page.getByRole("region", { name: /^Given/ });

  await expect(toBuy.getByText(gift)).toBeVisible();
  const link = toBuy.getByRole("listitem").filter({ hasText: gift }).getByRole("link", { name: /example\.com/ });
  await expect(link).toHaveAttribute("href", "https://www.example.com/basket");
  await expect(link).toHaveAttribute("rel", /noopener/);

  await page.getByRole("button", { name: `Bought: ${gift}` }).click();
  await expect(ready.getByText(gift)).toBeVisible();
  await expect(page.getByRole("button", { name: `Bought: ${gift}` })).toHaveCount(0);

  await page.getByRole("button", { name: `Given: ${gift}` }).click();
  await expect(given.getByText(gift)).toBeVisible();

  // The newest toast is the one whose Undo belongs to the last tap.
  await page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "Marked given" })
    .getByRole("button", { name: "Undo" })
    .click();
  await expect(ready.getByText(gift)).toBeVisible();

  // The person page offers the same step, and the day goes on their timeline.
  await page.goto(personUrl);
  await page.getByRole("button", { name: `Given: ${gift}` }).click();
  await expect(page.getByRole("button", { name: `Given: ${gift}` })).toHaveCount(0);
  await page.goto("/gifts");
  await expect(given.getByText(gift)).toBeVisible();
});

test("a stored link that is not a web address is never offered", async ({ page }) => {
  await ensureSignedIn(page);
  const project = test.info().project.name;
  const person = `Unlinked ${project} ${STAMP}`;
  const gift = `Odd link ${project} ${STAMP}`;
  await createContact(page, person);

  await page.goto("/gifts");
  await page.getByRole("button", { name: "Add a gift" }).click();
  const form = page.getByRole("region", { name: "Add a gift" });
  await form.getByLabel("Search people").fill(person);
  await form.getByRole("button", { name: person }).click();
  await form.getByLabel("What is it?").fill(gift);
  // The browser accepts this as a URL; it must still not become a link.
  await form.getByLabel("Link").fill("javascript:alert(1)");
  await form.getByRole("button", { name: "Add", exact: true }).click();

  const row = page.getByRole("listitem").filter({ hasText: gift });
  await expect(row).toBeVisible();
  await expect(row.locator("a[target=_blank]")).toHaveCount(0);
});
