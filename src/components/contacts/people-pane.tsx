"use client";

import * as React from "react";
import Link from "next/link";
import { cn, displayName, initialsOf } from "@/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";

export interface PanePerson {
  id: string;
  firstName: string;
  lastName: string | null;
  nickname: string | null;
  avatarPath: string | null;
}

export interface DuePanePerson extends PanePerson {
  /** Already worded in the account's timezone — "3d overdue", "today". */
  due: string;
}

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
 * The people beside the person: who is due, or everyone, without leaving the
 * page you are on. Hidden below `xl`, where there is no room for both and the
 * People page does this job.
 *
 * Both lists arrive already filtered by the privacy lock; nothing here decides
 * who may be shown.
 */
export function PeoplePane({
  currentId,
  due,
  dueTotal,
  everyone,
}: {
  currentId: string;
  due: DuePanePerson[];
  /** Everyone due, which can be more than the rows sent. */
  dueTotal: number;
  everyone: PanePerson[];
}) {
  const [view, setView] = React.useState<View>(
    () => chosenView ?? (due.some((person) => person.id === currentId) ? "due" : "everyone"),
  );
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

  return (
    <nav
      aria-label="Switch person"
      className="sticky top-20 hidden max-h-[calc(100dvh-6rem)] min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-sidebar xl:flex"
    >
      <div className="grid grid-cols-2 gap-1 border-b border-border p-2">
        <ViewButton active={view === "due"} onClick={() => choose("due")}>
          Due now{dueTotal > 0 ? ` (${dueTotal})` : ""}
        </ViewButton>
        <ViewButton active={view === "everyone"} onClick={() => choose("everyone")}>
          Everyone
        </ViewButton>
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto p-2">
        {view === "due" && due.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">You&apos;re all caught up.</p>
        ) : (
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
            {view === "due"
              ? due.map((person) => (
                  <Row
                    key={person.id}
                    person={person}
                    detail={person.due}
                    current={person.id === currentId}
                  />
                ))
              : sorted.map((person) => (
                  <Row key={person.id} person={person} current={person.id === currentId} />
                ))}
          </ul>
        )}
      </div>

      <Link
        href={view === "due" ? "/people?due=actionable&sort=overdue" : "/people"}
        className="border-t border-border px-4 py-2.5 text-xs font-medium text-accent-11 underline-offset-4 hover:underline"
      >
        Search and filter
      </Link>
    </nav>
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
}: {
  person: PanePerson;
  detail?: string;
  current: boolean;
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
            <span className={cn("block truncate text-xs", !current && "text-[var(--warning-11)]")}>
              {detail}
            </span>
          ) : null}
        </span>
      </Link>
    </li>
  );
}
