import Link from "next/link";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { Columns2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getUserContext } from "@/server/user/context";
import { listPlaceSuggestions } from "@/server/queries/locations";
import { listPipeline, type PipelinePerson } from "@/server/queries/dating";
import {
  getDatingOutlook,
  listOpenDateIdeas,
  recallForContacts,
  type OutlookItem,
} from "@/server/queries/dating-outlook";
import { listPlans } from "@/server/queries/plans";
import { askAboutForContacts } from "@/server/queries/associates";
import { originsFor } from "@/server/queries/origins";
import { listTerms } from "@/server/taxonomy/queries";
import { canSeeDating } from "@/server/privacy/filter";
import { getPrivacyState } from "@/server/privacy/lock";
import { PipelineList } from "@/components/dating/pipeline-list";
import { OutlookSections, type OutlookView } from "@/components/dating/outlook-sections";
import { PlansFilter } from "@/components/plans/plans-filter";
import { PlansSection } from "@/components/plans/plans-section";
import { ListCapNotice } from "@/components/ui/list-cap-notice";
import { applyCap } from "@/lib/list-cap";
import { calendarDateInTz, diffPlainDays, plainDateFromDb } from "@/lib/dates";
import { activityForPlanCategory, dayLabel, nextStep } from "@/lib/dating-outlook";
import { formatPlanTime } from "@/lib/plan-time";
import { readReminderPolicy } from "@/lib/reminders";

export const metadata: Metadata = { title: "Dating" };
export const dynamic = "force-dynamic";

/** One more than this is fetched, so the page can tell a full list from a cut one. */
const PLAN_CAP = 200;

export default async function DatingPage({
  searchParams,
}: {
  searchParams: Promise<{ done?: string }>;
}) {
  const { user, prefs, timezone } = await getUserContext();

  // Gate before any dating data is fetched — a redirect after loading would
  // still have put the rows into the response.
  if (prefs.hideDating) redirect("/");
  if (!(await canSeeDating(prefs.hideDating))) {
    const { enabled } = await getPrivacyState();
    redirect(enabled ? "/unlock?next=/dating" : "/");
  }

  const { done } = await searchParams;
  const closedOnly = done === "1";
  const origins = await originsFor(user.id);

  const [
    pipeline,
    planRows,
    planCategories,
    placeSuggestions,
    outlook,
    ideas,
    activityTypes,
  ] = await Promise.all([
    listPipeline(user.id),
    // The same plans the rest of the app holds, filtered to the people this
    // page is about — plus the ones saved against nobody.
    // Nearest first once a home base is set. Without one every distance is null
    // and `withDistance` leaves the list in the order it arrived, which is the
    // status-then-newest order it has always been in.
    listPlans(user.id, {
      romanticOnly: true,
      closedOnly,
      take: PLAN_CAP + 1,
      origin: origins.home,
      unit: origins.unit,
      sortByDistance: Boolean(origins.home),
    }),
    listTerms(user.id, "PLAN_CATEGORY"),
    listPlaceSuggestions(user.id, timezone),
    getDatingOutlook(user.id, timezone),
    listOpenDateIdeas(user.id),
    listTerms(user.id, "DATE_ACTIVITY_TYPE"),
  ]);
  // Capped here as it already is on /ideas. The list had no cap notice at all,
  // which was survivable while it held only what was still open; now that a
  // second view can fill the same page with finished ones, a silent cut would
  // be the wrong answer on either.
  const { items: plans, truncated: plansTruncated } = applyCap(planRows, PLAN_CAP);
  // What to ask each person you have a meetup arranged with — only for
  // planned rows, where there is a conversation coming to prepare for.
  const [askAbout, recall] = await Promise.all([
    askAboutForContacts(user.id, [
      ...plans.flatMap((plan) =>
        plan.status === "PLANNED" && plan.contact ? [plan.contact.id] : [],
      ),
      ...outlook.upcoming.map((item) => item.contact.id),
    ]),
    recallForContacts(
      user.id,
      [...pipeline.stages.flatMap((stage) => stage.people), ...pipeline.unstaged].map(
        (person) => person.id,
      ),
      timezone,
    ),
  ]);
  const today = calendarDateInTz(new Date(), timezone);

  const whenLabel = (item: OutlookItem) =>
    [dayLabel(today, item.day), formatPlanTime(item.startMinute)].filter(Boolean).join(" · ");

  // What to remember is for the next time you see them, so a second date
  // further out does not repeat it.
  const isNextWith = (item: Omit<OutlookItem, "categorySlug">) =>
    outlook.upcoming.find((other) => other.contact.id === item.contact.id)?.id === item.id;

  const outlookView = ({ categorySlug, ...item }: OutlookItem): OutlookView => ({
    ...item,
    when: whenLabel({ categorySlug, ...item }),
    hasStarted: diffPlainDays(item.day, today) >= 0,
    activityTypeId: activityForPlanCategory(categorySlug, activityTypes),
    ...(isNextWith(item)
      ? {
          nextTimeNotes: recall.get(item.contact.id)?.nextTimeNotes ?? null,
          askAbout: askAbout.get(item.contact.id) ?? null,
        }
      : { nextTimeNotes: null, askAbout: null }),
  });

  const personView = (person: PipelinePerson, terminal: boolean) => {
    const last = recall.get(person.id)?.last ?? null;
    const next = outlook.upcoming.find((item) => item.contact.id === person.id) ?? null;
    return {
      ...person,
      lastDateLabel: last
        ? [dayLabel(today, last.day), last.venue].filter(Boolean).join(" · ")
        : null,
      lastDateRating: last?.rating ?? null,
      nextDateLabel: next ? `${whenLabel(next)} · ${next.title}` : null,
      nextStep: nextStep({
        terminal,
        isPartner: person.isPartner,
        today,
        lastContactDay: person.lastInteractionAt
          ? calendarDateInTz(person.lastInteractionAt, timezone)
          : null,
        lastDate: last,
        hasUpcoming: next !== null,
        hasUnlogged: outlook.unlogged.some((item) => item.contact.id === person.id),
      }),
    };
  };

  // Everyone still in the pipeline, for the "who with?" picker.
  const people = pipeline.stages
    .filter((stage) => !stage.terminal)
    .flatMap((stage) => stage.people)
    .concat(pipeline.unstaged)
    .map((person) => ({
      id: person.id,
      firstName: person.firstName,
      lastName: person.lastName,
    }));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Dating</h2>
          <p className="text-xs text-muted-foreground">
            {pipeline.total} {pipeline.total === 1 ? "person" : "people"}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button asChild variant="outline" className="h-11 px-3">
            <Link href="/dating/patterns">
              <Sparkles />
              Patterns
            </Link>
          </Button>
          {pipeline.total >= 2 ? (
            <Button asChild variant="outline" className="h-11 px-3">
              <Link href="/dating/compare">
                <Columns2 />
                Compare
              </Link>
            </Button>
          ) : null}
        </div>
      </div>

      <OutlookSections
        upcoming={outlook.upcoming.map(outlookView)}
        unlogged={outlook.unlogged.map(outlookView)}
        activityTypes={activityTypes}
        blurPrivate={prefs.blurPrivateNotes}
      />

      <PipelineList
        stages={pipeline.stages.map((stage) => ({
          id: stage.term.id,
          label: stage.term.label,
          icon: stage.term.icon,
          color: stage.term.color,
          terminal: stage.terminal,
          people: stage.people.map((person) => personView(person, stage.terminal)),
        }))}
        unstaged={pipeline.unstaged.map((person) => personView(person, false))}
        timezone={timezone}
        today={today}
        activityTypes={activityTypes}
        ideas={ideas}
      />

      <PlansFilter basePath="/dating" closedOnly={closedOnly} />

      <PlansSection
        title="Date ideas"
        plans={plans.map((plan) => ({
          distance: plan.distance,
          place: plan.place ? { name: plan.place.name, mapHref: plan.place.mapHref } : null,
          id: plan.id,
          title: plan.title,
          status: plan.status,
          location: plan.location,
          address: plan.address,
          url: plan.url,
          estimatedCostCents: plan.estimatedCostCents,
          currency: plan.currency,
          notes: plan.notes,
          checklist: plan.checklist,
          plannedFor: plan.plannedFor ? plainDateFromDb(plan.plannedFor) : null,
          plannedStartMinute: plan.plannedStartMinute,
          plannedDurationMinutes: plan.plannedDurationMinutes,
          reminderDaysBefore: readReminderPolicy(plan.reminderDaysBefore),
          categoryId: plan.categoryId,
          category: plan.category
            ? {
                label: plan.category.label,
                icon: plan.category.icon,
                color: plan.category.color,
              }
            : null,
          contact: plan.contact,
          dateActivityId: activityForPlanCategory(plan.category?.slug, activityTypes),
          askAbout:
            plan.status === "PLANNED" && plan.contact
              ? (askAbout.get(plan.contact.id) ?? null)
              : null,
        }))}
        categories={planCategories}
        dateActivities={activityTypes}
        people={people}
        places={placeSuggestions.items}
        placesTruncated={placeSuggestions.truncated}
        defaultOpen={plans.length > 0}
      />
      {plansTruncated ? (
        <ListCapNotice
          shown={plans.length}
          noun="date ideas"
          hint={
            closedOnly
              ? "Only the most recent are shown."
              : "Mark some done or archived to see the rest."
          }
        />
      ) : null}
    </div>
  );
}
