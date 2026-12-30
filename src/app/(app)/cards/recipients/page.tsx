import type { Metadata } from "next";
import { getUserContext } from "@/server/user/context";
import { privacyScope } from "@/server/privacy/filter";
import { dataKeyAvailable } from "@/server/crypto/data-encryption";
import { listCardHouseholdOptions, listRecipients } from "@/server/queries/cards";
import { CONTACT_OPTIONS_CAP, listContactOptions } from "@/server/queries/contacts";
import { listTerms } from "@/server/taxonomy/queries";
import { applyCap } from "@/lib/list-cap";
import { Icon } from "@/components/nav/icon";
import { EmptyState } from "@/components/ui/empty-state";
import { ListCapNotice } from "@/components/ui/list-cap-notice";
import { CardsHeader, CardsUnavailable } from "@/components/cards/cards-header";
import { AddToCardList, RecipientList } from "@/components/cards/recipient-form";

export const metadata: Metadata = { title: "Card list" };
export const dynamic = "force-dynamic";

// Never cached for offline reading: no CacheThisPage.

export default async function CardRecipientsPage() {
  const { user } = await getUserContext();

  if (!dataKeyAvailable()) {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <CardsHeader title="Card list" current="recipients" />
        <CardsUnavailable />
      </div>
    );
  }

  const scope = await privacyScope();
  const [recipients, households, cardTypes, contactRows] = await Promise.all([
    listRecipients(user.id, scope),
    listCardHouseholdOptions(user.id, scope),
    listTerms(user.id, "CARD_TYPE"),
    listContactOptions(user.id, CONTACT_OPTIONS_CAP + 1),
  ]);

  // Over-fetched by one so the page can say when the picker ran out.
  const { items: contactList, truncated: contactsTruncated } = applyCap(contactRows, CONTACT_OPTIONS_CAP);
  const contacts = contactList.map((contact) => ({
    id: contact.id,
    firstName: contact.firstName,
    lastName: contact.lastName,
    nickname: contact.nickname,
  }));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <CardsHeader
        title="Card list"
        subtitle="Who gets a card each year, and where it goes."
        current="recipients"
      />

      <AddToCardList
        startOpen={recipients.length === 0}
        contacts={contacts}
        cardTypes={cardTypes}
        households={households}
      />

      {recipients.length === 0 ? (
        <EmptyState
          icon={<Icon name="Mail" />}
          title="Nobody on your card list yet"
          description="Add people above, or use Add to card list on someone's page."
        />
      ) : (
        <RecipientList recipients={recipients} contacts={contacts} cardTypes={cardTypes} />
      )}

      {contactsTruncated ? (
        <ListCapNotice
          shown={contacts.length}
          noun="people in the pickers"
          hint="The least recently contacted drop off first."
        />
      ) : null}
    </div>
  );
}
