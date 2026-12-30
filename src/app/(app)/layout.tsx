import { redirect } from "next/navigation";
import { AppearanceSync } from "@/components/providers/theme-provider";
import { AccountTimezoneProvider } from "@/components/providers/account-timezone";
import { WeekStartProvider } from "@/components/providers/week-start";
import { BottomNav } from "@/components/nav/bottom-nav";
import { Sidebar } from "@/components/nav/sidebar";
import { TopBar } from "@/components/nav/top-bar";
import { getUserContext } from "@/server/user/context";
import { toWeekStart } from "@/lib/calendar-grid";
import { listContactOptions } from "@/server/queries/contacts";
import {
  listLocalitySuggestions,
  listPlaceSuggestions,
} from "@/server/queries/locations";
import { LocalityOptions } from "@/components/form/locality-options";
import { listTerms } from "@/server/taxonomy/queries";
import { fieldsFor } from "@/server/queries/custom-fields";
import { QuickLogFab } from "@/components/nav/quick-log-fab";
import { OfflineBanner } from "@/components/offline/offline";
import { PrivacyActivityController } from "@/components/privacy/privacy-activity-controller";
import { LockNowButton } from "@/components/privacy/lock-now";
import {
  ACTIVITY_HEARTBEAT_MS,
  getPrivacyState,
  IDLE_TIMEOUT_MS,
  recordProtectedReadActivity,
} from "@/server/privacy/lock";

export const dynamic = "force-dynamic";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { user, prefs, timezone } = await getUserContext();

  // Setup is not finished until the wizard says so. Existing accounts were
  // backfilled by the migration that added the column, so an upgrade never
  // drags anyone back through this.
  if (!prefs.onboardingCompletedAt) redirect("/welcome");

  // Loaded once for the whole shell so the floating log button works from any
  // screen without each page having to supply it.
  const privacy = await getPrivacyState();
  const [contacts, interactionTypes, interactionFields, places, localities] =
    await Promise.all([
      listContactOptions(user.id),
      listTerms(user.id, "INTERACTION_TYPE"),
      fieldsFor(user.id, "INTERACTION", null),
      listPlaceSuggestions(user.id, timezone),
      listLocalitySuggestions(user.id),
    ]);
  const activity =
    privacy.enabled && privacy.unlocked
      ? await recordProtectedReadActivity()
      : null;
  const expiresAt = activity?.ok ? activity.expiresAt : privacy.expiresAt;

  return (
    <PrivacyActivityController
      enabled={privacy.enabled}
      unlocked={privacy.unlocked}
      expiresAt={expiresAt}
      idleTimeoutMs={IDLE_TIMEOUT_MS}
      heartbeatMs={ACTIVITY_HEARTBEAT_MS}
    >
      {/* Wraps the whole shell, not just `main`: the floating log button is a
          sibling of it and opens a date picker of its own. */}
      <WeekStartProvider value={toWeekStart(prefs.weekStartsOn)}>
        {/* Beside it for the same reason: the picker that needs the week start
            is the one that needs the zone. */}
        <AccountTimezoneProvider value={timezone}>
          <div className="min-h-dvh">
            <AppearanceSync accent={prefs.accent} density={prefs.density} />
            <Sidebar hideDating={prefs.hideDating} />
            <div className="lg:pl-60">
              <TopBar
                name={user.name}
                email={user.email}
                hideDating={prefs.hideDating}
                privacyControl={
                  privacy.enabled && privacy.unlocked ? <LockNowButton /> : null
                }
              />
              {/* A page showing two panes marks itself with `data-wide-page`;
                  everything else keeps the narrower reading width. */}
              <main className="pb-nav mx-auto w-full max-w-5xl has-[[data-wide-page]]:max-w-7xl px-4 pt-4 lg:px-6 lg:pb-10">
                {/* Rendered on the server, so it says how old this copy actually is
                  rather than when the browser noticed it was offline. */}
                <OfflineBanner renderedAt={new Date().toISOString()} />
                {children}
              </main>
            </div>
            <QuickLogFab
              contacts={contacts}
              types={interactionTypes}
              customFields={interactionFields}
              places={places.items}
              placesTruncated={places.truncated}
            />
            <BottomNav hideDating={prefs.hideDating} />
            {/* One set for the whole shell: every city, state and country box in
                the app points its `list` at these ids. */}
            <LocalityOptions localities={localities} />
          </div>
        </AccountTimezoneProvider>
      </WeekStartProvider>
    </PrivacyActivityController>
  );
}
