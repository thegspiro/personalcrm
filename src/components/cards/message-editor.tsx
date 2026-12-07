"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Field, Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/form/submit-button";
import { useAction } from "@/components/form/use-action";
import { saveSeasonMessageAction } from "@/server/actions/cards";
import { CARD_TEXT_MAX, UNREADABLE } from "@/lib/cards";
import type { Readable } from "@/server/services/cards";

/**
 * The standard message for one card type in one year, with last year's beside
 * it to work from.
 *
 * The action needs `body` present and reads an empty one as "remove". So a
 * message that cannot be read is shown as such with no form at all; replacing
 * it is a deliberate step that opens an empty box, never a save that happens
 * to carry one.
 */
export function MessageEditor({
  year,
  cardTypeId,
  label,
  body,
  lastYear,
}: {
  year: number;
  cardTypeId: string;
  label: string;
  body: Readable | null;
  lastYear: Readable | null;
}) {
  const run = useAction();
  const [replacing, setReplacing] = React.useState(false);
  const headingId = `message-${cardTypeId}-heading`;
  const fieldId = `message-${cardTypeId}-body`;
  const unreadable = body !== null && !("value" in body);
  const current = body !== null && "value" in body ? body.value : "";

  return (
    <section aria-labelledby={headingId} className="rounded-xl border border-border bg-card p-4">
      <h3 id={headingId} className="text-sm font-semibold">
        {label}
      </h3>
      <div className="mt-3 grid min-w-0 gap-3 md:grid-cols-2">
        {unreadable && !replacing ? (
          <div className="grid min-w-0 content-start gap-1.5">
            <Label>{`${label} message for ${year}`}</Label>
            <p className="text-sm italic text-muted-foreground">{UNREADABLE}</p>
            <div>
              <Button type="button" size="sm" variant="outline" onClick={() => setReplacing(true)}>
                Write a new one
              </Button>
            </div>
          </div>
        ) : (
          // Keyed by the stored text so the box re-mounts on what was saved.
          <form
            key={current}
            action={(form) => void run(() => saveSeasonMessageAction(form), "Saved")}
            className="grid min-w-0 content-start gap-2"
          >
            <input type="hidden" name="year" value={year} />
            <input type="hidden" name="cardTypeId" value={cardTypeId} />
            <Field
              label={`${label} message for ${year}`}
              htmlFor={fieldId}
              hint="Leave it empty to remove it."
            >
              <Textarea id={fieldId} name="body" rows={5} maxLength={CARD_TEXT_MAX} defaultValue={current} />
            </Field>
            <div>
              <SubmitButton size="sm">Save message</SubmitButton>
            </div>
          </form>
        )}
        <div className="grid min-w-0 content-start gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">{year - 1}</p>
          <div className="whitespace-pre-line rounded-lg border-l-2 border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
            {lastYear === null ? (
              `No ${label} message for ${year - 1}.`
            ) : "value" in lastYear ? (
              lastYear.value
            ) : (
              <span className="italic">{UNREADABLE}</span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
