import { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * Turning a saved plan into the thing it became.
 *
 * A plan ends by pointing at an `Interaction` rather than by being deleted, so
 * "we did this on the 4th" survives — and an interaction rather than a
 * `DateEntry` because a plan carried out with a friend never produces one of
 * those.
 *
 * Shared because there are two ways in and they must agree. Logging a date with
 * a plan picked from "From a saved idea" closes it through `createDateEntry`;
 * `completePlan` closes it for anyone else. Left inline in the dating action,
 * the second one would have had to reimplement the scoping below, and the two
 * would have drifted the first time either changed.
 */

/**
 * Close `planId` against the interaction it turned into.
 *
 * The scoping is in the `where` clause rather than in a prior read, and
 * `updateMany` is deliberate: an id from a tampered form then matches nothing
 * and quietly does nothing, instead of reaching another account's row or a plan
 * saved against a different person. A plan saved for nobody in particular is
 * fair game for anyone, which is the `contactId: null` arm.
 */
export async function closePlanAsInteraction(
  tx: Tx,
  args: {
    ownerId: string;
    planId: string;
    /** Who it was with, or null for a plan saved against nobody. */
    contactId: string | null;
    interactionId: string;
    occurredAt: Date;
  },
): Promise<void> {
  const { ownerId, planId, contactId, interactionId, occurredAt } = args;

  await tx.plan.updateMany({
    where: {
      id: planId,
      ownerId,
      OR: contactId ? [{ contactId }, { contactId: null }] : [{ contactId: null }],
    },
    data: {
      status: "DONE",
      usedAt: occurredAt,
      usedInInteractionId: interactionId,
    },
  });
}

/** The plan a date was being logged from had already been finished. */
export class PlanAlreadyClosedError extends Error {}

/**
 * Take a plan out of circulation before writing the date it became.
 *
 * Claimed first so that two submissions of one form cannot both write a date:
 * the `UPDATE` locks the row, and the second finds nothing left to claim. An id
 * that matches no plan of this person's still does nothing, as
 * `closePlanAsInteraction` has always treated a tampered form.
 */
export async function claimPlanForDate(
  tx: Tx,
  args: { ownerId: string; planId: string; contactId: string; occurredAt: Date },
): Promise<void> {
  const { ownerId, planId, contactId, occurredAt } = args;
  const mine = { id: planId, ownerId, OR: [{ contactId }, { contactId: null }] };

  const claimed = await tx.plan.updateMany({
    where: { ...mine, status: { in: ["OPEN", "PLANNED"] } },
    data: { status: "DONE", usedAt: occurredAt },
  });
  if (claimed.count > 0) return;
  if (await tx.plan.findFirst({ where: mine, select: { id: true } })) {
    throw new PlanAlreadyClosedError();
  }
}
