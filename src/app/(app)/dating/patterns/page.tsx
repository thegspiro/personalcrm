import Link from "next/link";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PatternsView } from "@/components/dating/patterns-view";
import { datingPatterns } from "@/lib/dating-patterns";
import { canSeeDating } from "@/server/privacy/filter";
import { getPrivacyState } from "@/server/privacy/lock";
import { listPatternDates } from "@/server/queries/dating-outlook";
import { getUserContext } from "@/server/user/context";

export const metadata: Metadata = { title: "Patterns" };
export const dynamic = "force-dynamic";

export default async function PatternsPage() {
  const { user, prefs } = await getUserContext();

  // Before anything is fetched, as on the other two dating pages.
  if (prefs.hideDating) redirect("/");
  if (!(await canSeeDating(prefs.hideDating))) {
    const { enabled } = await getPrivacyState();
    redirect(enabled ? "/unlock?next=/dating/patterns" : "/");
  }

  const patterns = datingPatterns(await listPatternDates(user.id));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex items-center gap-2">
        <Button asChild variant="ghost" size="icon" className="size-11" aria-label="Back to dating">
          <Link href="/dating">
            <ArrowLeft />
          </Link>
        </Button>
        <div>
          <h2 className="text-lg font-semibold tracking-tight">What works for you</h2>
          <p className="text-xs text-muted-foreground">
            From your own ratings, across everyone you&apos;ve dated.
          </p>
        </div>
      </div>

      <PatternsView patterns={patterns} />
    </div>
  );
}
