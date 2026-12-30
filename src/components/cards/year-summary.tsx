import type * as React from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";

/**
 * The top of the year view: how many cards of each type to buy, and how far
 * the run has got. Every number arrives already counted by the query from the
 * rows the lock lets this request see; nothing here counts anything itself.
 */

export function YearSummary({
  total,
  byType,
  addressed,
  missingAddress,
  printed,
  sent,
  missingHref,
}: {
  total: number;
  byType: { cardTypeId: string | null; label: string; count: number }[];
  addressed: number;
  missingAddress: number;
  printed: number;
  sent: number;
  /** The list narrowed to the cards the warning is about. */
  missingHref: string;
}) {
  return (
    <>
      <section aria-label="Summary" className="rounded-xl border border-border bg-card p-4">
        {byType.length > 0 ? (
          <ul aria-label="Cards by type" className="grid gap-2.5">
            {byType.map((type) => (
              <li key={`${type.cardTypeId ?? "none"}:${type.label}`} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
                <span className="truncate text-sm">{type.label}</span>
                <span className="text-sm font-semibold tabular-nums">{type.count}</span>
                {/* Decoration only: the count beside it carries the number. */}
                <span aria-hidden className="col-span-2 h-1.5 overflow-hidden rounded-full bg-muted">
                  <span
                    className="block h-full rounded-full bg-accent-9"
                    style={{ width: `${total > 0 ? Math.round((type.count / total) * 100) : 0}%` }}
                  />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No cards counted yet.</p>
        )}
        <dl className="mt-4 grid grid-cols-3 gap-2 border-t border-border pt-3">
          <Stat label="Addressed" value={`${addressed}/${total}`} />
          <Stat label="Labels printed" value={String(printed)} />
          <Stat label="Sent" value={String(sent)} />
        </dl>
      </section>
      {missingAddress > 0 ? (
        <Link
          href={missingHref}
          className="flex min-h-11 items-center justify-between gap-3 rounded-lg bg-[color-mix(in_oklab,var(--warning)_20%,transparent)] px-3 py-2 text-sm font-medium text-[var(--warning-11)] underline-offset-4 hover:underline"
        >
          {missingAddress === 1
            ? "1 card is missing a mailing address"
            : `${missingAddress} cards are missing a mailing address`}
          <ChevronRight className="size-4 shrink-0" aria-hidden />
        </Link>
      ) : null}
    </>
  );
}

/** Label first in the markup, so it reads "Labels printed 2"; number first on screen. */
function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col-reverse">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>{" "}
      <dd className="text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

/** Previous and next year, each offered only while it stays a valid card year. */
export function YearSwitcher({
  year,
  prev,
  next,
  hrefFor,
}: {
  year: number;
  prev: boolean;
  next: boolean;
  hrefFor: (year: number) => string;
}): React.ReactElement {
  const arrow =
    "inline-flex size-11 items-center justify-center rounded-full lg:size-8 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";
  return (
    <div className="flex items-center gap-1 rounded-full border border-border bg-card px-1 py-0.5">
      {prev ? (
        <Link href={hrefFor(year - 1)} aria-label={`Show ${year - 1}`} className={arrow}>
          <ChevronLeft className="size-4" />
        </Link>
      ) : (
        <span aria-hidden className="size-11 lg:size-8" />
      )}
      <span className="px-1 text-sm font-medium tabular-nums">{year}</span>
      {next ? (
        <Link href={hrefFor(year + 1)} aria-label={`Show ${year + 1}`} className={arrow}>
          <ChevronRight className="size-4" />
        </Link>
      ) : (
        <span aria-hidden className="size-11 lg:size-8" />
      )}
    </div>
  );
}
