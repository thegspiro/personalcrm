import Link from "next/link";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/nav/icon";
import {
  MIN_GROUP_DATES,
  MIN_RATED_DATES,
  type DatingPatterns,
  type PatternGroup,
} from "@/lib/dating-patterns";

const GROUPS = [
  { key: "activity", title: "What you did", icon: "Sparkles", one: "activity", many: "activities" },
  { key: "place", title: "Where you went", icon: "MapPin", one: "place", many: "places" },
  { key: "source", title: "How you met", icon: "Users", one: "way", many: "ways" },
] as const;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * What your ratings say, as ranked lists.
 *
 * Every average is printed beside how many dates and people it rests on. Two
 * lovely evenings with one person say more about them than about coffee, and
 * only the counts can show that.
 */
export function PatternsView({ patterns }: { patterns: DatingPatterns }) {
  if (!patterns.ready) {
    const missing = MIN_RATED_DATES - patterns.rated;
    return (
      <EmptyState
        icon={<Icon name="Sparkles" />}
        title="Not enough rated dates yet"
        description={`Rate ${plural(missing, "more date", "more dates")} and this page will compare what you did, where you went and how you met.`}
        action={
          <Button asChild variant="outline" className="h-11">
            <Link href="/dating">Back to dating</Link>
          </Button>
        }
      />
    );
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <p className="rounded-xl border border-border bg-card px-4 py-3 text-sm">
        You rate your dates <strong>{patterns.average!.toFixed(1)} out of 5</strong> on average,
        across {plural(patterns.rated, "rated date", "rated dates")}.
        {patterns.again.answered > 1
          ? ` You'd repeat ${patterns.again.yes} of the ${patterns.again.answered} you answered that for.`
          : ""}
      </p>

      {GROUPS.map((group) => (
        <GroupCard
          key={group.key}
          title={group.title}
          icon={group.icon}
          one={group.one}
          many={group.many}
          group={patterns[group.key]}
        />
      ))}

      <p className="text-xs text-muted-foreground">
        These are your own ratings, not advice. A few dates can swing an average a long way.
      </p>
    </div>
  );
}

function GroupCard({
  title,
  icon,
  one,
  many,
  group,
}: {
  title: string;
  icon: string;
  one: string;
  many: string;
  group: PatternGroup;
}) {
  return (
    <section className="min-w-0 rounded-xl border border-border bg-card px-4 py-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <Icon name={icon} className="size-4 text-muted-foreground" />
        {title}
      </h3>
      {group.rows.length > 0 ? (
        <ol className="mt-2 grid grid-cols-[minmax(0,1fr)] divide-y divide-border/70">
          {group.rows.map((row) => (
            <li key={row.label} className="flex min-w-0 items-baseline justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">
                  {row.label}
                </p>
                <p className="text-xs text-muted-foreground">
                  {plural(row.rated, "date", "dates")} with {plural(row.people, "person", "people")}
                  {row.again.answered > 1
                    ? `, would repeat ${row.again.yes} of ${row.again.answered}`
                    : ""}
                </p>
              </div>
              <p className="shrink-0 text-sm font-semibold tabular-nums">
                {row.average.toFixed(1)}
                <span className="font-normal text-muted-foreground"> / 5</span>
              </p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-1 text-xs text-muted-foreground">
          Nothing has {MIN_GROUP_DATES} rated dates yet.
        </p>
      )}
      {group.tooFew > 0 && group.rows.length > 0 ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {plural(group.tooFew, one, many)} left out, with only one rated date each.
        </p>
      ) : null}
    </section>
  );
}
