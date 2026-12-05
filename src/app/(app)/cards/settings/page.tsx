import type { Metadata } from "next";
import { getUserContext } from "@/server/user/context";
import { dataKeyAvailable } from "@/server/crypto/data-encryption";
import { getCardSettings } from "@/server/queries/cards";
import { CardsHeader, CardsUnavailable } from "@/components/cards/cards-header";
import { CardSettingsForm } from "@/components/cards/card-settings-form";
// The label faces, for the sample under each font choice. Imported here and on
// the label page only.
import "../label-fonts.css";

export const metadata: Metadata = { title: "Card settings" };
export const dynamic = "force-dynamic";

// Never cached for offline reading: no CacheThisPage.

export default async function CardSettingsPage() {
  const { user } = await getUserContext();

  if (!dataKeyAvailable()) {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <CardsHeader title="Card settings" current="settings" />
        <CardsUnavailable />
      </div>
    );
  }

  const settings = await getCardSettings(user.id);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <CardsHeader
        title="Card settings"
        subtitle="How your cards are signed, and how the labels print."
        current="settings"
      />
      <CardSettingsForm settings={settings} />
    </div>
  );
}
