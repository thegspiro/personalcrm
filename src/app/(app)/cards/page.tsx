import type { Metadata } from "next";
import Link from "next/link";
import { getUserContext } from "@/server/user/context";
import { privacyScope } from "@/server/privacy/filter";
import { dataKeyAvailable } from "@/server/crypto/data-encryption";
import { getCardSettings, getYearView, type CardRow as CardRowData } from "@/server/queries/cards";
import { listTerms } from "@/server/taxonomy/queries";
import { cardYearFromParam, isValidCardYear } from "@/lib/cards";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/nav/icon";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { CardsHeader, CardsUnavailable } from "@/components/cards/cards-header";
import { YearSummary, YearSwitcher } from "@/components/cards/year-summary";
import { CardRow, type CardRowItem } from "@/components/cards/card-row";
import { StartYearButton } from "@/components/cards/start-year-button";

export const metadata: Metadata = { title: "Holiday cards" };
export const dynamic = "force-dynamic";

// No CacheThisPage here, or on any card page: card pages are never kept for
// offline reading.

const MONTH = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });

/**
 * "Alex: Moved to Arlington (August)", naming whose event it is on a card for
 * several people; a year-only event names no month it never had.
 */
function lifeEventText(event: CardRowData["lifeEvents"][number]): string {
  const when = event.precision === "YEAR" ? String(event.date.getUTCFullYear()) : MONTH.format(event.date);
  return `${event.contactName}: ${event.title} (${when})`;
}

/**
 * Status chips, by `?filter=`. A skipped card is out of this year's run, so it
 * appears only under Skipped, never as still to send, print or address.
 */
const STATUS_FILTERS = {
  missing: { label: "Missing address", matches: (c: CardRowData) => !c.skipped && !c.mailable },
  unsent: { label: "Not sent", matches: (c: CardRowData) => !c.skipped && c.sentAt === null },
  sent: { label: "Sent", matches: (c: CardRowData) => c.sentAt !== null },
  unprinted: { label: "Label not printed", matches: (c: CardRowData) => !c.skipped && c.labelPrintedAt === null },
  skipped: { label: "Skipped", matches: (c: CardRowData) => c.skipped },
} as const;
type StatusFilter = keyof typeof STATUS_FILTERS;

function toItem(card: CardRowData): CardRowItem {
  return {
    id: card.id,
    envelopeName: card.envelopeName,
    greetingName: card.greetingName,
    cardTypeId: card.cardTypeId,
    cardTypeLabel: card.cardTypeLabel,
    mailable: card.mailable,
    hasArchivedMember: card.hasArchivedMember,
    personalNote: card.personalNote,
    fromLine: card.fromLine,
    lastYearNote: card.lastYearNote,
    lifeEvents: card.lifeEvents.map(lifeEventText),
    printed: card.labelPrintedAt !== null,
    sent: card.sentAt !== null,
    skipped: card.skipped,
  };
}

export default async function CardsPage({
  searchParams,
}: {
  searchParams: Promise<{ year?: string | string[]; type?: string | string[]; filter?: string | string[] }>;
}) {
  const { user, timezone } = await getUserContext();

  if (!dataKeyAvailable()) {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <CardsHeader title="Holiday cards" current="year" />
        <CardsUnavailable />
      </div>
    );
  }

  const now = new Date();
  const params = await searchParams;
  const year = cardYearFromParam(params.year, now, timezone);
  const scope = await privacyScope();

  const [view, cardTypes, settings] = await Promise.all([
    getYearView(user.id, scope, year, now, timezone),
    listTerms(user.id, "CARD_TYPE"),
    getCardSettings(user.id),
  ]);
  // The per-card from line's placeholder; "From" when unset or unreadable.
  const accountFromLine = settings.fromLine && "value" in settings.fromLine ? settings.fromLine.value : null;

  // Filters narrow rows the query already filtered for the lock; nothing here
  // counts anything the summary does not already show.
  const typeFilter = typeof params.type === "string" ? params.type : null;
  const statusFilter =
    typeof params.filter === "string" && Object.hasOwn(STATUS_FILTERS, params.filter)
      ? (params.filter as StatusFilter)
      : null;
  const shown = view.cards.filter((card) => {
    if (statusFilter) return STATUS_FILTERS[statusFilter].matches(card);
    if (typeFilter === "none") return card.cardTypeId === null;
    if (typeFilter) return card.cardTypeId === typeFilter;
    return true;
  });

  const base = `/cards?year=${year}`;
  const chips = [
    { href: base, label: "All", active: !typeFilter && !statusFilter },
    // One chip per type: the summary can list a type twice (sent cards under
    // the label they went out with), but the filter is by type.
    ...view.byType
      .filter((type, index) => view.byType.findIndex((t) => t.cardTypeId === type.cardTypeId) === index)
      .map((type) => ({
        href: `${base}&type=${type.cardTypeId ?? "none"}`,
        label: type.label,
        active: typeFilter === (type.cardTypeId ?? "none"),
      })),
    ...(Object.keys(STATUS_FILTERS) as StatusFilter[]).map((key) => ({
      href: `${base}&filter=${key}`,
      label: STATUS_FILTERS[key].label,
      active: statusFilter === key,
    })),
  ];

  const switcher = (
    <YearSwitcher
      year={year}
      prev={isValidCardYear(year - 1, now, timezone)}
      next={isValidCardYear(year + 1, now, timezone)}
      hrefFor={(y) => `/cards?year=${y}`}
    />
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <CardsHeader
        title={`Holiday cards ${year}`}
        subtitle={view.seasonExists ? `${view.total} on list` : undefined}
        current="year"
        aside={switcher}
      />

      {!view.seasonExists ? (
        <EmptyState
          icon={<Icon name="Mail" />}
          title={`No cards for ${year} yet`}
          description="Starting the year gives everyone on your card list a card, with their usual card type."
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <StartYearButton year={year} label={`Start ${year}`} />
              <Button asChild size="sm" variant="outline">
                <Link href="/cards/recipients">Edit the card list</Link>
              </Button>
            </div>
          }
        />
      ) : (
        <>
          <YearSummary
            total={view.total}
            byType={view.byType}
            addressed={view.addressed}
            missingAddress={view.missingAddress}
            printed={view.printed}
            sent={view.sent}
            missingHref={`${base}&filter=missing`}
          />

          <div className="grid grid-cols-2 gap-2">
            <Button asChild className="h-11 lg:h-10">
              <Link href={`/cards/${year}/labels`}>
                <Icon name="Printer" />
                Print labels
              </Link>
            </Button>
            <Button asChild variant="outline" className="h-11 lg:h-10">
              <Link href={`/cards/messages?year=${year}`}>Standard messages</Link>
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <StartYearButton year={year} label={`Add new recipients to ${year}`} variant="ghost" />
          </div>

          <nav aria-label="Filter cards" className="-mx-1 overflow-x-auto px-1">
            <ul className="flex gap-1.5">
              {chips.map((chip) => (
                <li key={chip.href}>
                  <Link
                    href={chip.href}
                    aria-current={chip.active ? "page" : undefined}
                    className={cn(
                      "inline-flex min-h-11 lg:min-h-9 items-center whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                      chip.active
                        ? "border-transparent bg-accent-3 text-accent-11"
                        : "border-border bg-card hover:bg-muted",
                    )}
                  >
                    {chip.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>

          {view.cards.length === 0 ? (
            <EmptyState
              icon={<Icon name="Mail" />}
              title="No cards this year"
              description="Add people to your card list, then add them to this year."
              action={
                <Button asChild size="sm" variant="outline">
                  <Link href="/cards/recipients">Edit the card list</Link>
                </Button>
              }
            />
          ) : shown.length === 0 ? (
            <EmptyState compact title="Nothing matches this filter" />
          ) : (
            <ul aria-label="Cards" className="grid grid-cols-[minmax(0,1fr)] gap-2">
              {shown.map((card) => (
                <CardRow
                  key={card.id}
                  card={toItem(card)}
                  year={year}
                  cardTypes={cardTypes}
                  accountFromLine={accountFromLine}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
