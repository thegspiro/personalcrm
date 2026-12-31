import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  unstable_rethrow: () => {},
}));
vi.mock("@/server/actions/contacts", () => ({}));
vi.mock("@/server/actions/details", () => ({}));

const { TermSelect } = await import("@/components/form/term-select");
const { ContactForm } = await import("@/components/contacts/contact-form");
const { TaskList } = await import("@/components/lists/task-list");

// Next injects React for preserved JSX; the Node renderer used directly here
// does not run through Next's compiler.
Object.assign(globalThis, { React });

/**
 * A native select whose value matches no option shows the first one, and then
 * submits it. The first cases here turned an untouched box into a lost answer.
 */
describe("a select shows the value it was given", () => {
  const term = { id: "t1", label: "Dinner", icon: null, color: null };
  const select = (defaultValue: string | null) =>
    renderToStaticMarkup(
      React.createElement(TermSelect, {
        name: "typeId",
        id: "type",
        label: "Type",
        terms: [term],
        defaultValue,
      } as never),
    );

  it("keeps a type that has been turned off since", () => {
    expect(select("gone")).toMatch(/<option value="gone" selected="">Current type \(turned off\)/);
  });

  it("adds nothing for one still in use, or none", () => {
    expect(select("t1")).not.toContain("turned off");
    expect(select(null)).not.toContain("turned off");
  });

  it("starts a new person on the account's default, preset or not", () => {
    const html = renderToStaticMarkup(
      React.createElement(ContactForm, {
        categories: [],
        meetingSources: [],
        defaultCadenceDays: 180,
      } as never),
    );
    expect(html).toMatch(/<option value="180" selected="">/);
  });
});

describe("an overdue task", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T16:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  const list = (day: number) =>
    renderToStaticMarkup(
      React.createElement(TaskList, {
        tasks: [
          {
            id: "a",
            title: "Call back",
            notes: null,
            dueDate: { year: 2026, month: 6, day },
            completedAt: null,
            contact: null,
          },
        ],
        timezone: "America/New_York",
      } as never),
    );

  it.each([14, 8, 1])("is marked overdue when it was due on the %ith", (day) => {
    expect(list(day)).toContain("font-medium text-destructive");
  });

  it("is not marked on the day itself", () => {
    expect(list(15)).not.toContain("font-medium text-destructive");
  });
});
