import type { Metadata } from "next";
import Link from "next/link";
import { getUserContext } from "@/server/user/context";
import { dataKeyAvailable } from "@/server/crypto/data-encryption";
import { getSeasonMessages } from "@/server/queries/cards";
import { cardYearFromParam, isValidCardYear } from "@/lib/cards";
import { Icon } from "@/components/nav/icon";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { CardsHeader, CardsUnavailable } from "@/components/cards/cards-header";
import { YearSwitcher } from "@/components/cards/year-summary";
import { MessageEditor } from "@/components/cards/message-editor";

export const metadata: Metadata = { title: "Card messages" };
export const dynamic = "force-dynamic";

// Never cached for offline reading: no CacheThisPage.

export default async function CardMessagesPage({
  searchParams,
}: {
  searchParams: Promise<{ year?: string | string[] }>;
}) {
  const { user, timezone } = await getUserContext();

  if (!dataKeyAvailable()) {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <CardsHeader title="Standard messages" current="messages" />
        <CardsUnavailable />
      </div>
    );
  }

  const now = new Date();
  const year = cardYearFromParam((await searchParams).year, now, timezone);
  // Message text only, one per card type: no card or count, so no lock scope.
  const messages = await getSeasonMessages(user.id, year);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <CardsHeader
        title={`Standard messages ${year}`}
        subtitle="What each kind of card says inside, with last year's to work from."
        current="messages"
        aside={
          <YearSwitcher
            year={year}
            prev={isValidCardYear(year - 1, now, timezone)}
            next={isValidCardYear(year + 1, now, timezone)}
            hrefFor={(y) => `/cards/messages?year=${y}`}
          />
        }
      />

      {messages.length === 0 ? (
        <EmptyState
          icon={<Icon name="Mail" />}
          title="No card types"
          description="Card types are the greetings your cards carry. Add one under Settings."
          action={
            <Button asChild size="sm" variant="outline">
              <Link href="/settings">Open settings</Link>
            </Button>
          }
        />
      ) : (
        messages.map((message) => (
          <MessageEditor
            key={message.cardTypeId}
            year={year}
            cardTypeId={message.cardTypeId}
            label={message.label}
            body={message.body}
            lastYear={message.lastYear}
          />
        ))
      )}
    </div>
  );
}
