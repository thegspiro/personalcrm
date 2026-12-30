import * as React from "react";
import Link from "next/link";
import { cn, displayName, initialsOf } from "@/lib/utils";
import { dueLabel } from "@/lib/cadence";
import { Icon } from "@/components/nav/icon";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatPartialDate, formatPartialRange } from "@/lib/date-precision";
import { relativeInstant, termColorClasses } from "@/lib/format";
import type { PlainDate } from "@/lib/dates";
import type { DashboardStats, OverdueContact, UpcomingDate } from "@/server/queries/dashboard";
import type { HappeningDigest, HappeningDigestEntry } from "@/server/queries/happenings";
import { AVAILABILITY_BADGES } from "@/lib/happenings";
import { AcknowledgeHappeningButton } from "./happening-actions";

export function WidgetShell({
  title,
  icon,
  href,
  hrefLabel,
  testId,
  children,
  className,
}: {
  title: string;
  icon: string;
  href?: string;
  hrefLabel?: string;
  testId?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={className} data-testid={testId}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Icon name={icon} className="size-4 text-muted-foreground" />
          {title}
        </CardTitle>
        {href ? (
          <Link href={href} className="shrink-0 text-xs font-medium text-accent-11 hover:underline">
            {hrefLabel ?? "See all"}
          </Link>
        ) : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-1 text-xs text-muted-foreground">{children}</p>;
}

export function OverdueWidget({ contacts }: { contacts: OverdueContact[] }) {
  const dueNow = contacts.filter((contact) => contact.daysUntilDue <= 0);
  const comingUp = contacts.filter((contact) => contact.daysUntilDue > 0);

  const rows = (items: OverdueContact[], upcoming: boolean) => (
    <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      {items.map((contact) => (
        <li key={contact.id}>
          <Link
            href={`/people/${contact.id}`}
            className="flex min-w-0 items-center gap-2.5 rounded-lg px-1 py-1.5 transition-colors hover:bg-muted"
          >
            <Avatar className="size-8">
              <AvatarFallback>{initialsOf(contact.firstName, contact.lastName)}</AvatarFallback>
            </Avatar>
            {/* Under the name on a phone: at the right edge the floating button
                sits on top of it. */}
            <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 sm:flex-row sm:items-center sm:gap-2.5">
              <span className="min-w-0 max-w-full truncate text-sm sm:flex-1">{displayName(contact)}</span>
              <span
                className={cn(
                  "shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium",
                  upcoming
                    ? "bg-accent/12 text-accent-11"
                    : "bg-destructive/12 text-destructive-11",
                )}
              >
                {dueLabel(contact.daysUntilDue)}
              </span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );

  return (
    <WidgetShell title="Time to reach out" icon="BellRing" href="/people?due=soon&sort=overdue" testId="widget-overdue">
      {contacts.length === 0 ? (
        <Empty>Nobody is due now or soon. Nice.</Empty>
      ) : (
        <div className="grid gap-3">
          {dueNow.length > 0 ? (
            <section aria-label="Due now">
              <p className="mb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Due now</p>
              {rows(dueNow, false)}
            </section>
          ) : null}
          {comingUp.length > 0 ? (
            <section aria-label="Coming up">
              <p className="mb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Coming up</p>
              {rows(comingUp, true)}
            </section>
          ) : null}
        </div>
      )}
    </WidgetShell>
  );
}

export function UpcomingDatesWidget({ dates }: { dates: UpcomingDate[] }) {
  return (
    <WidgetShell title="Coming up" icon="CalendarDays" testId="widget-upcoming-dates">
      {dates.length === 0 ? (
        <Empty>Nothing in the next few weeks.</Empty>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          {dates.map((item) => (
            <li key={item.id}>
              <Link
                href={`/people/${item.contact.id}`}
                className="flex min-w-0 items-center gap-2.5 rounded-lg px-1 py-1.5 transition-colors hover:bg-muted"
              >
                <span
                  className={cn(
                    "flex size-8 shrink-0 items-center justify-center rounded-full",
                    termColorClasses(item.term?.color),
                  )}
                >
                  <Icon name={item.term?.icon ?? "CalendarDays"} className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">
                    {displayName(item.contact)}
                    {item.turning !== null ? (
                      <span className="text-muted-foreground"> turns {item.turning}</span>
                    ) : null}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {item.label} · {formatPartialDate(item.displayDate, item.precision, { short: true })}
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-[11px] font-medium text-muted-foreground">
                  {item.daysAway === 0 ? "today" : `${item.daysAway}d`}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </WidgetShell>
  );
}

export interface RecentInteraction {
  id: string;
  title: string | null;
  occurredAt: Date;
  type: { label: string; icon: string | null; color: string | null } | null;
  contacts: Array<{ id: string; firstName: string; lastName: string | null }>;
}

export function RecentWidget({
  interactions,
  timezone,
  title = "Recent activity",
  icon = "History",
}: {
  interactions: RecentInteraction[];
  timezone: string;
  title?: string;
  icon?: string;
}) {
  return (
    <WidgetShell title={title} icon={icon} href="/timeline">
      {interactions.length === 0 ? (
        <Empty>Nothing logged yet.</Empty>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          {interactions.map((interaction) => (
            <li key={interaction.id}>
              <Link
                href={
                  interaction.contacts[0] ? `/people/${interaction.contacts[0].id}` : "/timeline"
                }
                className="flex min-w-0 items-center gap-2.5 rounded-lg px-1 py-1.5 transition-colors hover:bg-muted"
              >
                <span
                  className={cn(
                    "flex size-8 shrink-0 items-center justify-center rounded-full",
                    termColorClasses(interaction.type?.color),
                  )}
                >
                  <Icon name={interaction.type?.icon ?? "MessageSquare"} className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">
                    {interaction.title ?? interaction.type?.label ?? "Interaction"}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {interaction.contacts.map((c) => displayName(c)).join(", ")}
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">
                  {relativeInstant(interaction.occurredAt, timezone)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </WidgetShell>
  );
}

export interface TaskRow {
  id: string;
  title: string;
  dueDate: PlainDate | null;
  contact: { id: string; firstName: string; lastName: string | null } | null;
}

export function TasksWidget({ tasks }: { tasks: TaskRow[] }) {
  return (
    <WidgetShell title="Things to do" icon="CircleCheck" href="/tasks#things-to-do" hrefLabel="All follow-ups">
      {tasks.length === 0 ? (
        <Empty>Nothing outstanding.</Empty>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          {tasks.map((task) => (
            <li key={task.id} className="min-w-0">
              <Link
                href={task.contact ? `/people/${task.contact.id}#tasks` : "/tasks#things-to-do"}
                aria-label={
                  task.contact
                    ? `${task.title} — follow up with ${displayName(task.contact)}`
                    : `${task.title} — view in Follow-ups`
                }
                className="flex min-w-0 items-center gap-2 rounded-lg px-1 py-1 transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{task.title}</span>
                  {task.contact ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      {displayName(task.contact)}
                    </span>
                  ) : null}
                </span>
                {task.dueDate ? (
                  <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">
                    {formatPartialDate(task.dueDate, "MONTH_DAY", { short: true })}
                  </span>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </WidgetShell>
  );
}

export interface IdeaRow {
  id: string;
  content: string;
  contact: { id: string; firstName: string; lastName: string | null } | null;
}

export function IdeasWidget({ ideas }: { ideas: IdeaRow[] }) {
  return (
    <WidgetShell title="Bring this up" icon="Lightbulb" href="/ideas">
      {ideas.length === 0 ? (
        <Empty>No ideas saved.</Empty>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          {ideas.map((idea) => (
            <li key={idea.id} className="px-1 py-1">
              <p className="text-sm">{idea.content}</p>
              {idea.contact ? (
                <Link
                  href={`/people/${idea.contact.id}`}
                  className="text-xs text-muted-foreground hover:text-foreground"
                >
                  {displayName(idea.contact)}
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </WidgetShell>
  );
}

export function StatsWidget({ stats }: { stats: DashboardStats }) {
  const tiles = [
    { label: "People", value: stats.people },
    { label: "Logged this month", value: stats.interactionsThisMonth },
    { label: "Overdue", value: stats.overdue },
    { label: "Open tasks", value: stats.openTasks },
  ];

  return (
    <WidgetShell title="At a glance" icon="ChartNoAxesColumn" className="lg:col-span-2">
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {tiles.map((tile) => (
          <div key={tile.label} className="rounded-lg bg-muted/60 px-3 py-2.5">
            <dt className="text-xs text-muted-foreground">{tile.label}</dt>
            <dd className="text-xl font-semibold tabular-nums">{tile.value}</dd>
          </div>
        ))}
      </dl>
    </WidgetShell>
  );
}

export interface DatingWidgetData {
  active: number;
  stageCounts: Array<{ label: string; icon: string | null; color: string | null; count: number }>;
  quiet: Array<{ id: string; firstName: string; lastName: string | null; lastInteractionAt: Date | null }>;
  upcoming: Array<{ id: string; title: string; occurredAt: Date; contactName: string }>;
}

export function DatingPipelineWidget({
  data,
  timezone,
  now,
}: {
  data: DatingWidgetData;
  timezone: string;
  now: Date;
}) {
  return (
    <WidgetShell
      title="Dating"
      icon="Heart"
      href="/dating"
      hrefLabel="Open"
      className="lg:col-span-2"
      testId="widget-dating"
    >
      {data.active === 0 ? (
        <Empty>Nobody in the pipeline right now.</Empty>
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
          <div className="flex min-w-0 flex-wrap gap-1.5">
            {data.stageCounts.map((stage) => (
              <span
                key={stage.label}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
                  termColorClasses(stage.color),
                )}
              >
                <Icon name={stage.icon ?? "CircleDot"} className="size-3" />
                {stage.label}
                <span className="tabular-nums">{stage.count}</span>
              </span>
            ))}
          </div>

          {data.upcoming.length > 0 ? (
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1">
              <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Coming up
              </p>
              {data.upcoming.map((item) => (
                <p key={item.id} className="flex min-w-0 items-center gap-2 text-sm">
                  <Badge variant="outline">{relativeInstant(item.occurredAt, timezone)}</Badge>
                  <span className="min-w-0 truncate">
                    {item.contactName} — {item.title}
                  </span>
                </p>
              ))}
            </div>
          ) : null}

          {data.quiet.length > 0 ? (
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1">
              <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Gone quiet
              </p>
              <div className="flex min-w-0 flex-wrap gap-1.5">
                {data.quiet.map((person) => (
                  <Link
                    key={person.id}
                    href={`/people/${person.id}`}
                    className="rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  >
                    {displayName(person)}
                    {person.lastInteractionAt ? (
                      <span>
                        {" "}
                        · {Math.round((now.getTime() - person.lastInteractionAt.getTime()) / 86_400_000)}d
                      </span>
                    ) : null}
                  </Link>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </WidgetShell>
  );
}

export function UpcomingInteractionsWidget({
  interactions,
  timezone,
}: {
  interactions: RecentInteraction[];
  timezone: string;
}) {
  if (interactions.length === 0) return null;
  return (
    <WidgetShell title="Planned" icon="CalendarClock">
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
        {interactions.map((interaction) => (
          <li key={interaction.id} className="flex min-w-0 items-center gap-2 px-1 py-1">
            <Badge variant="outline">Upcoming</Badge>
            <span className="min-w-0 flex-1 truncate text-sm">
              {interaction.title ?? interaction.type?.label ?? "Interaction"}
            </span>
            <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">
              {relativeInstant(interaction.occurredAt, timezone)}
            </span>
          </li>
        ))}
      </ul>
    </WidgetShell>
  );
}

/**
 * What the people you know have on — ahead of time, and just afterwards.
 *
 * Two lists in one card because they are two halves of the same habit: check
 * before you invite someone, and ask once they are back. Splitting them into
 * separate widgets would let a user enable the half that only pays off with
 * the other.
 */
export function HappeningsWidget({ digest }: { digest: HappeningDigest }) {
  const { ahead, justEnded } = digest;

  const when = (entry: HappeningDigestEntry) =>
    formatPartialRange(entry.date, entry.precision, entry.endDate, entry.endPrecision, {
      short: true,
    });

  return (
    <WidgetShell title="In their world" icon="CalendarHeart" testId="happenings-widget">
      {ahead.length === 0 && justEnded.length === 0 ? (
        <Empty>Nothing recorded about what people have on.</Empty>
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
          {ahead.length > 0 ? (
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <p className="px-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Coming up
              </p>
              <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                {ahead.map((entry) => {
                  const badge = AVAILABILITY_BADGES[entry.availability];
                  return (
                    <li key={entry.id} className="px-1 py-1">
                      <Link href={`/people/${entry.contact.id}`} className="group block min-w-0">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="min-w-0 truncate text-sm group-hover:underline">
                            {entry.title}
                          </span>
                          {badge ? <Badge variant="muted">{badge}</Badge> : null}
                          {entry.isTentative ? <Badge variant="muted">Maybe</Badge> : null}
                          {entry.phase === "ongoing" ? <Badge variant="muted">Now</Badge> : null}
                        </div>
                        <p className="truncate text-xs text-muted-foreground">
                          {displayName(entry.contact)} · {when(entry)}
                        </p>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {justEnded.length > 0 ? (
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <p className="px-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Ask how it went
              </p>
              <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                {justEnded.map((entry) => (
                  <li key={entry.id} className="flex min-w-0 items-center gap-2 px-1 py-1">
                    <Link href={`/people/${entry.contact.id}`} className="group min-w-0 flex-1">
                      <span className="block truncate text-sm group-hover:underline">
                        {entry.title}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {displayName(entry.contact)} · ended {when(entry)}
                      </span>
                    </Link>
                    <AcknowledgeHappeningButton
                      id={entry.id}
                      label={`Dismiss ${entry.title}`}
                    />
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </WidgetShell>
  );
}
