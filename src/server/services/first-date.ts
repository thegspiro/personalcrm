import "server-only";
import type { Prisma } from "@prisma/client";
import { calendarDateInTz, plainDateToDb } from "@/lib/dates";

type Tx = Prisma.TransactionClient;

/**
 * `RomanticProfile.firstDateOn` is the first date's day, and it has two
 * authors: the date log fills it in, and the profile form lets it be typed.
 *
 * So the log may move it only while the log is where it came from. The day the
 * log gave *before* a change says which it is: a stored day equal to that one
 * was the log's, and follows it. Any other was typed, for a first date from
 * before the log began, and stands unless something logged is earlier still.
 */

/**
 * The day of the earliest logged date, or null when none is logged.
 *
 * In the account's zone. The UTC day put a first date at 11:30pm in New York on
 * the following day's profile.
 */
export async function firstLoggedDay(
  tx: Tx,
  contactId: string,
  timeZone: string,
): Promise<Date | null> {
  const earliest = await tx.dateEntry.findFirst({
    where: { contactId },
    orderBy: { interaction: { occurredAt: "asc" } },
    select: { interaction: { select: { occurredAt: true } } },
  });
  return earliest
    ? plainDateToDb(calendarDateInTz(earliest.interaction.occurredAt, timeZone))
    : null;
}

/** Bring `firstDateOn` up to date after a date was logged, moved or removed. */
export async function followFirstDate(
  tx: Tx,
  contactId: string,
  timeZone: string,
  before: Date | null,
): Promise<void> {
  const profile = await tx.romanticProfile.findUnique({
    where: { contactId },
    select: { firstDateOn: true },
  });
  if (!profile) return;

  const stored = profile.firstDateOn;
  const after = await firstLoggedDay(tx, contactId, timeZone);
  const fromLog = stored === null || stored.getTime() === before?.getTime();
  const loggedEarlier = stored !== null && after !== null && after < stored;
  if (!fromLog && !loggedEarlier) return;
  if (stored?.getTime() === after?.getTime()) return;
  await tx.romanticProfile.update({ where: { contactId }, data: { firstDateOn: after } });
}
