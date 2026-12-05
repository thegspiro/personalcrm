import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getUserContext } from "@/server/user/context";
import { privacyScope } from "@/server/privacy/filter";
import { dataKeyAvailable } from "@/server/crypto/data-encryption";
import { hasRecentReauth } from "@/server/auth/recent-reauth";
import { getLabelSheet } from "@/server/queries/cards";
import { MAX_LABELS_PER_MARK } from "@/server/services/cards";
import { isValidCardYear } from "@/lib/cards";
import { CardsHeader, CardsUnavailable } from "@/components/cards/cards-header";
import { LabelAccessForm } from "@/components/cards/label-access-form";
import { LabelSheet } from "@/components/cards/label-sheet";
// The label faces. Imported here and on the card settings page only.
import "../../label-fonts.css";

export const metadata: Metadata = { title: "Labels" };
// Every request reads the session's re-entry window afresh. The response is
// sent `Cache-Control: private, no-store` by next.config.ts, and the page never
// opts into the offline cache.
export const dynamic = "force-dynamic";

/**
 * `?cards=id,id` (or the parameter repeated), de-duplicated and capped; absent
 * or empty means every unprinted card. A repeated parameter is a selection
 * too, never a silent fall back to the whole run.
 */
function selectionFrom(raw: string | string[] | undefined): "unprinted" | { cardIds: string[] } {
  if (raw === undefined) return "unprinted";
  const joined = Array.isArray(raw) ? raw.join(",") : raw;
  const ids = [...new Set(joined.split(",").map((id) => id.trim()).filter(Boolean))].slice(
    0,
    MAX_LABELS_PER_MARK,
  );
  return ids.length > 0 ? { cardIds: ids } : "unprinted";
}

export default async function CardLabelsPage({
  params,
  searchParams,
}: {
  params: Promise<{ year: string }>;
  searchParams: Promise<{ cards?: string | string[] }>;
}) {
  const { user, timezone } = await getUserContext();
  const { year: rawYear } = await params;
  const year = Number(rawYear);
  if (!/^[1-9]\d{3}$/.test(rawYear) || !isValidCardYear(year, new Date(), timezone)) notFound();

  const title = `Labels for ${year}`;

  if (!dataKeyAvailable()) {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <CardsHeader title={title} current="year" />
        <CardsUnavailable />
      </div>
    );
  }

  // The gate comes before any read: without a fresh re-entry nothing about a
  // label, a name or an address is fetched, let alone rendered.
  if (!(await hasRecentReauth())) {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <CardsHeader title={title} current="year" />
        <LabelAccessForm year={year} />
      </div>
    );
  }

  const scope = await privacyScope();
  const sheet = await getLabelSheet(user.id, scope, year, selectionFrom((await searchParams).cards));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <CardsHeader title={title} current="year" />
      <div className="min-w-0">
        <LabelSheet year={year} sheet={sheet} />
      </div>
    </div>
  );
}
