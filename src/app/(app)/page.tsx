import { getUserContext } from "@/server/user/context";
import { normalizeDashboardLayout, WIDGET_REGISTRY, widgetSetting } from "@/lib/dashboard";
import { prisma } from "@/server/db/client";
import { getContact, getPeoplePane, listContactOptions } from "@/server/queries/contacts";
import { listPlaceSuggestions } from "@/server/queries/locations";
import { listTerms } from "@/server/taxonomy/queries";
import { getDatingSummary } from "@/server/queries/dating";
import { canSeeDating } from "@/server/privacy/filter";
import { getPrivacyState } from "@/server/privacy/lock";
import {
  getOpenIdeas,
  getOpenTasks,
  getOverdueContacts,
  getRecentInteractions,
  getStats,
  getUpcomingDates,
  getUpcomingInteractions,
} from "@/server/queries/dashboard";
import { listPartnerOverviews } from "@/server/queries/partner";
import { PartnerCard } from "@/components/partner/partner-card";
import { getHappeningsDigest } from "@/server/queries/happenings";
import { QuickAddWidget } from "@/components/dashboard/quick-add";
import { fieldsFor } from "@/server/queries/custom-fields";
import { offlineCacheable } from "@/server/privacy/offline";
import { CacheThisPage } from "@/components/offline/offline";
import { SetupChecklist } from "@/components/onboarding/setup-checklist";
import { needsSetupChecklist } from "@/lib/setup-checklist";
import {
  DatingPipelineWidget,
  HappeningsWidget,
  IdeasWidget,
  OverdueWidget,
  RecentWidget,
  StatsWidget,
  TasksWidget,
  UpcomingDatesWidget,
  UpcomingInteractionsWidget,
} from "@/components/dashboard/widgets";
import { NextPersonCard } from "@/components/dashboard/next-person";
import { PeoplePane } from "@/components/contacts/people-pane";
import { lastContactLabel } from "@/lib/cadence";
import { callHref } from "@/lib/contact-methods";
import { plainDateFromDb } from "@/lib/dates";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const { user, prefs, timezone } = await getUserContext();

  // The dating widget is gated the same way the module is: hidden outright, or
  // withheld until the privacy lock is opened.
  const showDating = await canSeeDating(prefs.hideDating);
  // The dating widget is the most sensitive thing on this page, so its
  // presence rules out keeping a copy regardless of everything else.
  const cacheable = !showDating && (await offlineCacheable(user.id));

  // Two counts rather than a stored flag, so a step skipped in the wizard and
  // then done anyway ticks itself off.
  const [contactCount, interactionCount] = await Promise.all([
    prisma.contact.count({ where: { ownerId: user.id } }),
    prisma.interaction.count({ where: { ownerId: user.id } }),
  ]);
  const checklist = {
    hasPeople: contactCount > 0,
    hasInteractions: interactionCount > 0,
    hasInstalled: Boolean(prefs.pwaInstalledAt),
  };

  const layoutRow = await prisma.dashboardLayout.findUnique({ where: { userId: user.id } });
  const layout = normalizeDashboardLayout(layoutRow?.widgets).filter((entry) => entry.enabled);
  const enabled = new Set(layout.map((entry) => entry.id));

  // The list, the next person and "Time to reach out" are one thing, so the one
  // switch in settings covers all of it.
  const showPeople = enabled.has("overdue");

  const settingFor = (id: string, key: string, fallback: number) => {
    const entry = layout.find((item) => item.id === id);
    return entry ? widgetSetting(entry, key, fallback) : fallback;
  };

  // Only fetch what the layout actually renders.
  const [
    contacts,
    interactionTypes,
    overdue,
    upcomingDates,
    happenings,
    recent,
    upcomingInteractions,
    tasks,
    ideas,
    stats,
    datingSummary,
    interactionFields,
    placeSuggestions,
    partners,
    pane,
  ] = await Promise.all([
    showPeople || enabled.has("quick-add") ? listContactOptions(user.id) : [],
    showPeople || enabled.has("quick-add") ? listTerms(user.id, "INTERACTION_TYPE") : [],
    enabled.has("overdue")
      ? getOverdueContacts(user.id, timezone, settingFor("overdue", "limit", 8))
      : [],
    enabled.has("upcoming-dates")
      ? getUpcomingDates(
          user.id,
          timezone,
          settingFor("upcoming-dates", "windowDays", 45),
          settingFor("upcoming-dates", "limit", 8),
        )
      : [],
    enabled.has("happenings")
      ? getHappeningsDigest(user.id, timezone, {
          windowDays: settingFor("happenings", "windowDays", 21),
          lookBackDays: settingFor("happenings", "lookBackDays", 14),
          limit: settingFor("happenings", "limit", 8),
        })
      : { ahead: [], justEnded: [] },
    enabled.has("recent-interactions")
      ? getRecentInteractions(user.id, settingFor("recent-interactions", "limit", 8))
      : [],
    enabled.has("recent-interactions") ? getUpcomingInteractions(user.id) : [],
    enabled.has("open-tasks") ? getOpenTasks(user.id, settingFor("open-tasks", "limit", 8)) : [],
    enabled.has("idea-bank") ? getOpenIdeas(user.id, settingFor("idea-bank", "limit", 6)) : [],
    enabled.has("stats") ? getStats(user.id, timezone) : null,
    enabled.has("dating-pipeline") && showDating ? getDatingSummary(user.id) : null,
    enabled.has("quick-add") ? fieldsFor(user.id, "INTERACTION", null) : [],
    enabled.has("quick-add")
      ? listPlaceSuggestions(user.id, timezone)
      : { items: [], truncated: false },
    enabled.has("partner") ? listPartnerOverviews(user.id, timezone) : [],
    showPeople ? getPeoplePane(user.id, timezone) : null,
  ]);

  // Read again through the profile's own query, so what is shown about them
  // here is filtered exactly as it is there.
  const nextDue = pane?.due[0] ?? null;
  const nextPerson = nextDue ? await getContact(user.id, nextDue.id) : null;
  // While the lock is closed the end of something under way is withheld, for
  // the reason `lastContactLabel` gives.
  const privacy = await getPrivacyState();
  const nextLastContact = nextPerson
    ? lastContactLabel(nextPerson.lastInteractionAt, timezone, new Date(), {
        hideEnd: privacy.enabled && !privacy.unlocked,
      })
    : null;

  const mapInteractions = (rows: typeof recent) =>
    rows.map((row) => ({
      id: row.id,
      title: row.title,
      occurredAt: row.occurredAt,
      type: row.type ? { label: row.type.label, icon: row.type.icon, color: row.type.color } : null,
      contacts: row.participants.map((p) => p.contact),
    }));

  const widgets: Record<string, React.ReactNode> = {
    "quick-add": (
      <QuickAddWidget
        contacts={contacts}
        types={interactionTypes}
        customFields={interactionFields}
        places={placeSuggestions.items}
        placesTruncated={placeSuggestions.truncated}
      />
    ),
    partner:
      partners.length > 0 ? (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
          {partners.map((partner) => (
            <PartnerCard key={partner.id} partner={partner} onHome />
          ))}
        </div>
      ) : null,
    overdue: <OverdueWidget contacts={overdue} />,
    "upcoming-dates": <UpcomingDatesWidget dates={upcomingDates} />,
    happenings: <HappeningsWidget digest={happenings} />,
    "recent-interactions": (
      <>
        <UpcomingInteractionsWidget
          interactions={mapInteractions(upcomingInteractions)}
          timezone={timezone}
        />
        <RecentWidget interactions={mapInteractions(recent)} timezone={timezone} />
      </>
    ),
    "open-tasks": (
      <TasksWidget
        tasks={tasks.map((task) => ({
          id: task.id,
          title: task.title,
          dueDate: task.dueDate ? plainDateFromDb(task.dueDate) : null,
          contact: task.contact,
        }))}
      />
    ),
    "idea-bank": (
      <IdeasWidget
        ideas={ideas.map((idea) => ({
          id: idea.id,
          content: idea.content,
          contact: idea.contact,
        }))}
      />
    ),
    "dating-pipeline": datingSummary ? (
      <DatingPipelineWidget data={datingSummary} timezone={timezone} now={new Date()} />
    ) : null,
    stats: stats ? <StatsWidget stats={stats} /> : null,
  };

  const content = (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">
          Hi {user.name.split(" ")[0]}
        </h2>
        {pane ? <p className="text-xs text-muted-foreground">{dueSummary(pane)}</p> : null}
      </div>

      {needsSetupChecklist(checklist) ? <SetupChecklist {...checklist} /> : null}

      {nextDue && nextPerson ? (
        <NextPersonCard
          person={{
            id: nextPerson.id,
            firstName: nextPerson.firstName,
            lastName: nextPerson.lastName,
            nickname: nextPerson.nickname,
            avatarPath: nextPerson.avatarPath,
          }}
          due={nextDue.due}
          lastSeen={
            nextLastContact === null
              ? "Nothing logged yet"
              : nextLastContact.together
                ? `Together ${nextLastContact.text}`
                : `Last spoke ${nextLastContact.text}`
          }
          callHref={callHref(
            nextPerson.methods.map((method) => ({
              value: method.value,
              slug: method.type?.slug ?? null,
            })),
          )}
          ideas={nextPerson.ideas
            .filter((idea) => idea.status === "OPEN")
            .map((idea) => ({ id: idea.id, content: idea.content }))}
          interactionTypes={interactionTypes}
        />
      ) : null}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-2">
        {layout.map((entry) => {
          const node = widgets[entry.id];
          if (!node) return null;
          const definition = WIDGET_REGISTRY[entry.id];
          return (
            <div
              key={entry.id}
              className={cn(
                definition?.wide && "lg:col-span-2",
                // The list beside this already says it on a wide screen.
                entry.id === "overdue" && "xl:hidden",
              )}
            >
              {node}
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <>
      {cacheable ? <CacheThisPage /> : null}
      {pane ? (
        <div
          data-wide-page
          className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-[16rem_minmax(0,1fr)] xl:items-start"
        >
          <PeoplePane pane={pane} everyone={contacts} />
          {content}
        </div>
      ) : (
        content
      )}
    </>
  );
}

/** "9 people due now, 2 coming up." */
function dueSummary({ dueTotal, soonTotal }: { dueTotal: number; soonTotal: number }): string {
  const people = (count: number) => `${count} ${count === 1 ? "person" : "people"}`;
  if (dueTotal > 0) {
    return `${people(dueTotal)} due now${soonTotal > 0 ? `, ${soonTotal} coming up` : ""}.`;
  }
  return soonTotal > 0 ? `Nobody due now, ${soonTotal} coming up.` : "You're on top of things.";
}
