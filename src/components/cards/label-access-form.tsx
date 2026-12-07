"use client";

import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { SubmitButton } from "@/components/form/submit-button";
import { useAction } from "@/components/form/use-action";
import { confirmLabelAccessAction } from "@/server/actions/cards";

/**
 * The password re-entry in front of the label page. It renders nothing but
 * the form: the page has fetched no label, name or address to show yet. A
 * correct password opens a ten-minute window on this session and the refresh
 * that follows renders the sheet.
 */
export function LabelAccessForm({ year }: { year: number }) {
  const run = useAction();
  return (
    <section aria-labelledby="label-access-heading" className="rounded-xl border border-border bg-card p-4">
      <h3 id="label-access-heading" className="text-sm font-semibold">
        Enter your password to print {year} labels
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">
        The label page shows every mailing address at once, so it asks again. It stays open on this device for
        ten minutes.
      </p>
      <form
        action={(form) => void run(() => confirmLabelAccessAction(form))}
        className="mt-3 grid gap-3"
      >
        <Field label="Password" htmlFor="label-access-password">
          <Input
            id="label-access-password"
            name="currentPassword"
            type="password"
            autoComplete="current-password"
            required
          />
        </Field>
        <div>
          <SubmitButton size="sm">Show labels</SubmitButton>
        </div>
      </form>
    </section>
  );
}
