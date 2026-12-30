"use client";

import { SubmitButton } from "@/components/form/submit-button";
import type { ButtonProps } from "@/components/ui/button";
import { useAction } from "@/components/form/use-action";
import { startSeasonAction } from "@/server/actions/cards";

/**
 * Opens a year, or brings recipients added since into it; running it again
 * creates only what is missing. The confirmation names the year and never a
 * number of cards: the action's count includes recipients the closed lock
 * hides, so it is not returned at all.
 */
export function StartYearButton({
  year,
  label,
  variant,
}: {
  year: number;
  label: string;
  variant?: ButtonProps["variant"];
}) {
  const run = useAction();
  return (
    <form action={(form) => void run(() => startSeasonAction(form), `Cards are ready for ${year}.`)}>
      <input type="hidden" name="year" value={year} />
      <SubmitButton size="sm" variant={variant} className="h-11 lg:h-8">
        {label}
      </SubmitButton>
    </form>
  );
}
