import type { Metadata } from "next";
import { getUserContext } from "@/server/user/context";
import { prisma } from "@/server/db/client";
import { privacyScope, viaContactPrivacyWhere } from "@/server/privacy/filter";
import { listTerms } from "@/server/taxonomy/queries";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/nav/icon";
import { listContactOptions } from "@/server/queries/contacts";
import { AddGift, GiftList } from "@/components/lists/gift-list";
import { ListCapNotice } from "@/components/ui/list-cap-notice";
import { applyCap } from "@/lib/list-cap";
import { plainDateFromDb } from "@/lib/dates";
import { offlineCacheable } from "@/server/privacy/offline";
import { CacheThisPage } from "@/components/offline/offline";

export const metadata: Metadata = { title: "Gifts" };
export const dynamic = "force-dynamic";

/** One more than this is fetched, so the page can tell a full list from a cut one. */
const CAP = 200;

export default async function GiftsPage() {
  const { user } = await getUserContext();
  const scope = await privacyScope();

  const [rows, occasions, contacts, cacheable] = await Promise.all([
    prisma.gift.findMany({
      // A gift names the person it is for, so listing one bought for a private
      // contact discloses that contact while the lock is closed.
      where: { ownerId: user.id, ...viaContactPrivacyWhere(scope) },
      include: {
        occasion: true,
        contact: { select: { id: true, firstName: true, lastName: true } },
      },
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      take: CAP + 1,
    }),
    listTerms(user.id, "GIFT_OCCASION"),
    listContactOptions(user.id),
    offlineCacheable(user.id),
  ]);

  const { items: gifts, truncated } = applyCap(rows, CAP);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">Gifts</h2>
        <p className="text-xs text-muted-foreground">What to buy, what&apos;s ready to give, and what you&apos;ve given.</p>
      </div>

      {contacts.length > 0 ? <AddGift contacts={contacts} occasions={occasions} /> : null}

      {gifts.length === 0 ? (
        <EmptyState
          icon={<Icon name="Gift" />}
          title="No gifts yet"
          description="Save ideas as you hear them, here or on a person's page, so you're not stuck in December."
        />
      ) : (
        <GiftList
          gifts={gifts.map((gift) => ({
            id: gift.id,
            name: gift.name,
            description: gift.description,
            url: gift.url,
            status: gift.status,
            direction: gift.direction,
            occurredOn: gift.occurredOn ? plainDateFromDb(gift.occurredOn) : null,
            priceCents: gift.priceCents,
            currency: gift.currency,
            occasionId: gift.occasionId,
            occasion: gift.occasion ? { label: gift.occasion.label } : null,
            contact: gift.contact,
          }))}
          occasions={occasions}
        />
      )}
      {truncated ? (
        <ListCapNotice
          shown={gifts.length}
          noun="gifts"
          hint="Mark older ones as given to keep the list current."
        />
      ) : null}
      {cacheable ? <CacheThisPage /> : null}
    </div>
  );
}
