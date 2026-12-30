"use client";

import * as React from "react";
import Link from "next/link";
import { cn, displayName, initialsOf } from "@/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Input } from "@/components/ui/input";
import { searchPeople, type PeopleSearchResult } from "@/server/actions/contacts";
import type { PanePerson, PeoplePaneData } from "@/server/queries/contacts";

type View = "due" | "everyone";

/**
 * The view last picked, for as long as this browser tab is open.
 *
 * Opening another person mounts a new pane, so component state alone would
 * drop someone browsing "Everyone" back on "Due now" at every click. Only
 * event handlers write it, so the server's copy is always null and the first
 * render matches on both sides.
 */
let chosenView: View | null = null;

/**
 * The people beside the person: who is due, or everyone, or whoever matches a
 * search, without leaving the page you are on. Hidden below `xl`, where there
 * is no room for both and the People page does this job.
 *
 * Every list arrives already filtered by the privacy lock; nothing here
 * decides who may be shown.
 */
export function PeoplePane({
  currentId = null,
  pane,
  everyone,
}: {
  /** Whose page this is, or null on Today, which is nobody's. */
  currentId?: string | null;
  pane: PeoplePaneData;
  everyone: PanePerson[];
}) {
  const { due, soon, dueTotal } = pane;
  const [view, setView] = React.useState<View>(
    () =>
      chosenView ??
      (currentId === null || [...due, ...soon].some((person) => person.id === currentId)
        ? "due"
        : "everyone"),
  );
  const [query, setQuery] = React.useState("");
  const { result, failed } = usePeopleSearch(query);
  const searching = query.trim() !== "";
  const scroller = React.useRef<HTMLDivElement>(null);

  // Scrolls the list and never the page: `scrollIntoView` would move both.
  React.useEffect(() => {
    const box = scroller.current;
    const row = box?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!box || !row) return;
    const offset = row.getBoundingClientRect().top - box.getBoundingClientRect().top;
    box.scrollTop += offset - box.clientHeight / 2;
  }, [currentId, view]);

  const sorted = React.useMemo(() => {
    const collator = new Intl.Collator("en");
    return everyone.toSorted((a, b) => collator.compare(displayName(a), displayName(b)));
  }, [everyone]);

  function choose(next: View) {
    chosenView = next;
    setView(next);
  }

  const allMatches = `/people?q=${encodeURIComponent(query.trim())}`;

  return (
    <nav
      aria-label="Switch person"
      className="sticky top-20 hidden max-h-[calc(100dvh-6rem)] min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-sidebar xl:flex"
    >
      <div className="grid gap-2 border-b border-border p-2">
        <Input
          type="search"
          aria-label="Find in list"
          placeholder="Name, job, city, notes…"
          maxLength={100}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {searching ? null : (
          <div className="grid grid-cols-2 gap-1">
            <ViewButton active={view === "due"} onClick={() => choose("due")}>
              Due now{dueTotal > 0 ? ` (${dueTotal})` : ""}
            </ViewButton>
            <ViewButton active={view === "everyone"} onClick={() => choose("everyone")}>
              Everyone
            </ViewButton>
          </div>
        )}
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto p-2">
        {searching ? (
          <>
            <p role="status" className="px-2 py-1.5 text-xs text-muted-foreground">
              {failed
                ? "Could not search just now."
                : result === null
                  ? "Searching…"
                  : result.total === 0
                    ? "Nobody matches."
                    : `${result.total} ${result.total === 1 ? "match" : "matches"}`}
            </p>
            <Rows people={result?.people ?? []} currentId={currentId} />
          </>
        ) : view === "due" ? (
          <>
            {due.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">You&apos;re all caught up.</p>
            ) : (
              <Rows
                people={due.map((person) => ({ ...person, detail: person.due }))}
                currentId={currentId}
                urgent
              />
            )}
            {soon.length > 0 ? (
              <>
                <p className="px-2 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Coming up
                </p>
                <Rows
                  people={soon.map((person) => ({ ...person, detail: person.due }))}
                  currentId={currentId}
                />
              </>
            ) : null}
          </>
        ) : (
          <Rows people={sorted} currentId={currentId} />
        )}
      </div>

      <Link
        href={
          searching ? allMatches : view === "due" ? "/people?due=soon&sort=overdue" : "/people"
        }
        className="border-t border-border px-4 py-2.5 text-xs font-medium text-accent-11 underline-offset-4 hover:underline"
      >
        {searching ? "See all matches" : "Open the full list"}
      </Link>
    </nav>
  );
}

/**
 * Search as you type, a moment after the last keystroke.
 *
 * The answer carries the words it answers, so a slow reply to an earlier query
 * is never shown under a later one.
 */
function usePeopleSearch(query: string) {
  const wanted = query.trim();
  const [answer, setAnswer] = React.useState<{
    query: string;
    result: PeopleSearchResult | null;
  } | null>(null);

  React.useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      let result: PeopleSearchResult | null = null;
      try {
        const response = await searchPeople(wanted);
        result = response.ok ? (response.data ?? null) : null;
      } catch {
        // Offline, or the session ended: reported as a failed search.
      }
      if (!cancelled) setAnswer({ query: wanted, result });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [wanted]);

  const current = answer?.query === wanted ? answer : null;
  return { result: current?.result ?? null, failed: current !== null && current.result === null };
}

function Rows({
  people,
  currentId,
  urgent = false,
}: {
  people: Array<PanePerson & { detail?: string | null }>;
  currentId: string | null;
  urgent?: boolean;
}) {
  return (
    <ul className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
      {people.map((person) => (
        <Row
          key={person.id}
          person={person}
          detail={person.detail}
          current={person.id === currentId}
          urgent={urgent}
        />
      ))}
    </ul>
  );
}

function ViewButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "min-h-9 rounded-lg px-2 text-xs font-medium transition-colors",
        active ? "bg-accent-3 text-accent-11" : "text-muted-foreground hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

function Row({
  person,
  detail,
  current,
  urgent,
}: {
  person: PanePerson;
  detail?: string | null;
  current: boolean;
  urgent: boolean;
}) {
  return (
    <li className="min-w-0">
      {/* Not prefetched: every person page is rendered fresh, so prefetching a
          screenful of rows would ask the server for each of them unread. */}
      <Link
        href={`/people/${person.id}`}
        prefetch={false}
        aria-current={current ? "page" : undefined}
        className={cn(
          "flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors",
          current ? "bg-accent-3 text-accent-11" : "hover:bg-muted",
        )}
      >
        <Avatar className="size-8 shrink-0 text-xs">
          {person.avatarPath ? <AvatarImage src={person.avatarPath} alt="" /> : null}
          <AvatarFallback>{initialsOf(person.firstName, person.lastName)}</AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{displayName(person)}</span>
          {detail ? (
            <span
              className={cn(
                "block truncate text-xs",
                current ? "" : urgent ? "text-[var(--warning-11)]" : "text-muted-foreground",
              )}
            >
              {detail}
            </span>
          ) : null}
        </span>
      </Link>
    </li>
  );
}
