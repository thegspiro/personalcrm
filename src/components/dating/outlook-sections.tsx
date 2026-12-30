"use client";

import * as React from "react";
import Link from "next/link";
import { MapPin } from "lucide-react";
import { displayName } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import type { TermOption } from "@/components/form/term-select";
import { useAction } from "@/components/form/use-action";
import { AskAboutOnPlan } from "@/components/associates/ask-about";
import type { AskAbout } from "@/server/queries/associates";
import type { PlainDate } from "@/lib/dates";
import { setPlanStatus } from "@/server/actions/details";
import { LogDateSheet } from "./date-sheets";
import { PrivateText } from "./private-text";

export interface OutlookView {
  id: string;
  kind: "plan" | "logged";
  title: string;
  contact: { id: string; firstName: string; lastName: string | null };
  day: PlainDate;
  startMinute: number | null;
  /** "Tomorrow · 7:30 PM", worded on the server in the account's timezone. */
  when: string;
  /** Its day is here, so it can be written up. */
  hasStarted: boolean;
  location: string | null;
  mapHref: string | null;
  notes: string | null;
  checklist: { done: number; total: number } | null;
  activityTypeId: string | null;
  nextTimeNotes: string | null;
  askAbout: AskAbout | null;
}

/** Shown before the rest fold away, so a backlog cannot bury the page. */
const UNLOGGED_SHOWN = 3;

/**
 * The two ends of a date: getting ready for it, and writing it up.
 *
 * Both render nothing when they are empty, so a week with no plans leaves the
 * page starting at the people.
 */
export function OutlookSections({
  upcoming,
  unlogged,
  activityTypes,
  blurPrivate,
}: {
  upcoming: OutlookView[];
  unlogged: OutlookView[];
  activityTypes: TermOption[];
  blurPrivate: boolean;
}) {
  const run = useAction();
  const [logging, setLogging] = React.useState<OutlookView | null>(null);
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);

  function log(item: OutlookView) {
    setLogging(item);
    setOpen(true);
  }

  async function calledOff(id: string) {
    setBusy(id);
    await run(() => setPlanStatus(id, "OPEN"), "Back in date ideas");
    setBusy(null);
  }

  const row = (item: OutlookView) => (
    <li
      key={item.id}
      className="grid min-w-0 gap-2 rounded-xl border border-border bg-card px-3 py-3"
    >
      <div className="min-w-0">
        <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">{item.title}</p>
        <p className="text-xs text-muted-foreground">
          {item.when}
          {" with "}
          <Link
            href={`/people/${item.contact.id}`}
            className="font-medium text-accent-11 underline-offset-2 hover:underline"
          >
            {displayName(item.contact)}
          </Link>
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="h-11 flex-1" onClick={() => log(item)}>
          Say how it went
        </Button>
        <Button
          type="button"
          variant="outline"
          className="h-11"
          disabled={busy === item.id}
          onClick={() => void calledOff(item.id)}
        >
          Didn&apos;t happen
        </Button>
      </div>
    </li>
  );

  return (
    <>
      {unlogged.length > 0 ? (
        <section aria-labelledby="dating-unlogged" className="grid min-w-0 gap-2">
          <h3 id="dating-unlogged" className="text-sm font-semibold">
            How did it go?
          </h3>
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
            {unlogged.slice(0, UNLOGGED_SHOWN).map(row)}
          </ul>
          {unlogged.length > UNLOGGED_SHOWN ? (
            <details>
              <summary className="flex min-h-11 cursor-pointer items-center text-xs text-muted-foreground">
                {unlogged.length - UNLOGGED_SHOWN} more from earlier
              </summary>
              <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
                {unlogged.slice(UNLOGGED_SHOWN).map(row)}
              </ul>
            </details>
          ) : null}
        </section>
      ) : null}

      {upcoming.length > 0 ? (
        <section aria-labelledby="dating-upcoming" className="grid min-w-0 gap-2">
          <h3 id="dating-upcoming" className="text-sm font-semibold">
            Coming up
          </h3>
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
            {upcoming.map((item) => (
              <li
                key={item.id}
                className="grid min-w-0 gap-1.5 rounded-xl border border-border bg-card px-3 py-3"
              >
                <p className="text-xs font-medium text-accent-11">{item.when}</p>
                <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">
                  {item.title}
                </p>
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                  <Link
                    href={`/people/${item.contact.id}`}
                    className="font-medium text-accent-11 underline-offset-2 hover:underline"
                  >
                    {displayName(item.contact)}
                  </Link>
                  {item.location ? (
                    <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                      {item.location}
                    </span>
                  ) : null}
                  {item.mapHref ? (
                    <a
                      href={item.mapHref}
                      target="_blank"
                      rel="noreferrer noopener"
                      aria-label={`Open ${item.location ?? item.title} on a map`}
                      className="inline-flex items-center gap-0.5 text-accent-11 hover:underline"
                    >
                      <MapPin className="size-3" />
                      Map
                    </a>
                  ) : null}
                  {item.checklist ? (
                    <span>
                      {item.checklist.done} of {item.checklist.total} ready
                    </span>
                  ) : null}
                </div>
                {item.notes ? (
                  <p className="whitespace-pre-line break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {item.notes}
                  </p>
                ) : null}
                {item.nextTimeNotes ? (
                  <div className="min-w-0 rounded-md bg-muted/40 px-2 py-1.5">
                    <p className="text-[11px] font-medium text-muted-foreground">
                      You wanted to remember
                    </p>
                    <PrivateText
                      enabled={blurPrivate}
                      className="block whitespace-pre-line break-words text-sm [overflow-wrap:anywhere]"
                    >
                      {item.nextTimeNotes}
                    </PrivateText>
                  </div>
                ) : null}
                {item.askAbout ? (
                  <AskAboutOnPlan firstName={item.contact.firstName} askAbout={item.askAbout} />
                ) : null}
                {/* Only once its day is here. A plan with no time cannot say it is over, so
                    the way to write it up has to be here as well. */}
                {item.kind === "plan" && item.hasStarted ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="mt-1 h-11"
                    onClick={() => log(item)}
                  >
                    Say how it went
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {logging ? (
        <LogDateSheet
          open={open}
          onOpenChange={setOpen}
          person={logging.contact}
          plan={logging}
          activityTypes={activityTypes}
        />
      ) : null}
    </>
  );
}
