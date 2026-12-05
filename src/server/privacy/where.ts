import type { Prisma } from "@prisma/client";

/**
 * Where-fragments that keep private content out of query results while the
 * lock is closed.
 *
 * This is the actual enforcement point. Hiding a section in a component is not
 * a lock — with server components the data would still have been fetched and
 * serialised into the payload sent to the browser. Filtering here means locked
 * content never leaves the database.
 *
 * Deliberately pure and free of request context so it can be tested directly
 * against a database; `./filter.ts` supplies the live scope.
 */
export interface PrivacyScope {
  /** Private rows may be returned. */
  unlocked: boolean;
  /** The lock is configured and switched on. */
  enabled: boolean;
}

/** Applied to Contact queries. */
export function contactPrivacyWhere(scope: PrivacyScope): Prisma.ContactWhereInput {
  return scope.unlocked ? {} : { isPrivate: false };
}

/** Applied to Fact queries. */
export function factPrivacyWhere(scope: PrivacyScope): Prisma.FactWhereInput {
  return scope.unlocked ? {} : { isPrivate: false };
}

/**
 * Applied to Associate queries.
 *
 * Three conditions, and only the first is obvious. The row's own marker is
 * the first. The person it was *promoted into* is the second, because a
 * promoted entry keeps the name it was written under, and that name is now a
 * private contact's. Withholding only the join and leaving the row would still
 * say "there is someone called Bob, and he is tracked" from a page the lock
 * does not gate — the same disclosure `lifeEventPrivacyWhere` and the
 * relationship filter in `getContact` refuse, so the whole entry goes.
 *
 * The third is the people whose lives they are in. An associate is shown only
 * through a link to someone visible: one known only through private contacts
 * is that contact's business, exactly as it was when an entry hung off a
 * single person. One known through a private *and* a public friend stays, and
 * the private link is filtered off it by `viaContactPrivacyWhere`.
 *
 * The `OR` is built only inside the locked branch. Spread into a where-clause
 * from the unlocked branch it would be an empty member that matches nothing
 * rather than everything — the inversion `viaOptionalContactPrivacyWhere`
 * documents below.
 */
export function associatePrivacyWhere(
  scope: PrivacyScope,
): Prisma.AssociateWhereInput {
  if (scope.unlocked) return {};
  return {
    isPrivate: false,
    OR: [{ promotedContactId: null }, { promoted: { isPrivate: false } }],
    links: { some: { contact: { isPrivate: false } } },
  };
}

/**
 * Applied to AssociateNote queries, always beside `associatePrivacyWhere` on
 * the associate it belongs to.
 *
 * A note has no marker of its own — it follows its associate's — but it does
 * name who you heard it from, and "Alice told you" names Alice. A note heard
 * from a private contact is withheld with the lock closed, content and all:
 * what a private friend confided is theirs, whoever it is about.
 *
 * The conversation it was heard in is the second condition, and it takes
 * `interactionPrivacyWhere` whole: a note from a conversation marked private,
 * or from one where any participant or mention is private, is withheld for
 * exactly the reason the conversation is. Spelling out only the marker would
 * let a group dinner with a private friend at it be read back through what
 * someone else said there.
 *
 * Both members are `OR`s, so they are ANDed rather than spread — two `OR`
 * keys in one object keep only the second. Built only inside the locked
 * branch, for the same reason as the `OR` above.
 */
export function associateNotePrivacyWhere(
  scope: PrivacyScope,
): Prisma.AssociateNoteWhereInput {
  if (scope.unlocked) return {};
  return {
    AND: [
      { OR: [{ heardFromContactId: null }, { heardFrom: { isPrivate: false } }] },
      {
        OR: [
          { sourceInteractionId: null },
          { sourceInteraction: interactionPrivacyWhere(scope) },
        ],
      },
    ],
  };
}

/** Applied to Debt queries. */
export function debtPrivacyWhere(scope: PrivacyScope): Prisma.DebtWhereInput {
  return scope.unlocked ? {} : { isPrivate: false };
}

/**
 * Applied to Interaction queries.
 *
 * An interaction is withheld when it is itself marked private OR when any
 * participant is — logging "dinner" against a private person should not leak
 * through the timeline just because the interaction was never marked.
 */
export function interactionPrivacyWhere(scope: PrivacyScope): Prisma.InteractionWhereInput {
  if (scope.unlocked) return {};
  return {
    isPrivate: false,
    participants: { none: { contact: { isPrivate: true } } },
    mentions: { none: { contact: { isPrivate: true } } },
  };
}

/**
 * Applied to LifeEvent queries.
 *
 * A life event has one anchor contact and any number of participants, so
 * filtering on the anchor alone admits "Mum's wedding" when the person she
 * married is the private one. The timeline withheld that event and the settings
 * tally counted it, which answers how many hidden events exist from a page the
 * lock does not gate.
 */
export function lifeEventPrivacyWhere(scope: PrivacyScope): Prisma.LifeEventWhereInput {
  if (scope.unlocked) return {};
  return {
    contact: { isPrivate: false },
    participants: { none: { contact: { isPrivate: true } } },
  };
}

/** Applied to anything reached through a contact relation. */
export function viaContactPrivacyWhere(
  scope: PrivacyScope,
): { contact?: Prisma.ContactWhereInput } {
  return scope.unlocked ? {} : { contact: { isPrivate: false } };
}

/**
 * Applied where the contact relation is optional — a follow-up or an idea can
 * stand on its own, with no one attached.
 *
 * It has to be one fragment rather than `viaContactPrivacyWhere` dropped into
 * an `OR` beside `{ contactId: null }`, because that fragment is `{}` when
 * unlocked and an empty member of an `OR` matches nothing rather than
 * everything. That inversion emptied the whole list for exactly the accounts
 * entitled to see all of it — including every account that never switched the
 * lock on, which is unlocked by definition.
 */
export function viaOptionalContactPrivacyWhere(scope: PrivacyScope): {
  OR?: Array<{ contactId?: null; contact?: Prisma.ContactWhereInput }>;
} {
  return scope.unlocked
    ? {}
    : { OR: [{ contactId: null }, { contact: { isPrivate: false } }] };
}

/**
 * Applied to household lists.
 *
 * Household names and notes have no marker of their own, but a household whose
 * members include a private contact can identify that contact even after the
 * nested member list is filtered. That includes a mixed public/private
 * household: its free-text name or notes may still name the private member.
 * Empty households are retained because they contain no contact-derived
 * private information.
 */
export function householdPrivacyWhere(scope: PrivacyScope): Prisma.HouseholdWhereInput {
  if (scope.unlocked) return {};
  return { members: { none: { contact: { isPrivate: true } } } };
}

/**
 * Applied to holiday card recipients, and to cards through their `recipient`.
 *
 * A recipient with a private member is hidden whole while the lock is closed,
 * including a mixed public/private one. Its envelope line and greeting name
 * the people on the card, so the private person is identifiable from the
 * recipient itself even after the nested member list is filtered. A recipient
 * with no members is retained: it holds nothing derived from a contact.
 */
export function cardRecipientPrivacyWhere(scope: PrivacyScope): Prisma.CardRecipientWhereInput {
  if (scope.unlocked) return {};
  return { members: { none: { contact: { isPrivate: true } } } };
}
