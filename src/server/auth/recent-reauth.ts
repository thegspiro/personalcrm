import "server-only";
import { cookies } from "next/headers";
import { prisma } from "@/server/db/client";
import { SESSION_COOKIE, hashSessionToken } from "@/server/auth/session";

/**
 * The password re-entry window for the card label page.
 *
 * Printing labels puts every recipient's name and address on one sheet, so the
 * page asks for the account password first, and a correct answer opens a short
 * window on this session only. Like the privacy unlock, the moment lives on the
 * server session row and never in a cookie: a client cannot claim it, and it
 * dies with the session. Rotating or re-keying the session (signing in again,
 * changing the password) clears it — see `src/server/auth/session.ts`.
 *
 * Confirming the password itself is `confirmPasswordForOwner`
 * (`./reauth.ts`); the action that calls it then calls `markReauthenticated`.
 */

/** How long a re-entered password admits the label page. */
export const REAUTH_WINDOW_MS = 10 * 60 * 1000;

/** A timestamp this far ahead of the clock is skew; further is not trusted. */
const FUTURE_TOLERANCE_MS = 60 * 1000;

/**
 * Whether a re-entry at `at` still counts at `now`. The boundary is closed:
 * exactly ten minutes old is already expired. A timestamp more than a minute
 * in the future is refused, so a skewed clock or a tampered row cannot open a
 * window that never closes.
 */
export function isReauthFresh(at: Date | null, now: Date): boolean {
  if (!at) return false;
  const age = now.getTime() - at.getTime();
  if (age < -FUTURE_TOLERANCE_MS) return false;
  return age < REAUTH_WINDOW_MS;
}

/**
 * The session row backing this request, resolved as the privacy lock resolves
 * it (`src/server/privacy/lock.ts`): the session cookie, looked up by its hash.
 */
async function currentSession() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return prisma.session.findUnique({
    where: { tokenHash: hashSessionToken(token) },
    select: {
      id: true,
      userId: true,
      expiresAt: true,
      reauthenticatedAt: true,
      user: { select: { isActive: true } },
    },
  });
}

/** A row that still signs someone in: unexpired, on an active account. */
function usable(session: { expiresAt: Date; user: { isActive: boolean } }, now: Date): boolean {
  return session.user.isActive && session.expiresAt.getTime() > now.getTime();
}

/**
 * Record that `ownerId` just re-entered their password, on this session's row
 * only. Call it after `confirmPasswordForOwner(ownerId, …)` succeeds. Without
 * a usable session, or when the cookie's session belongs to another account
 * than the one whose password was checked, nothing is written: a correct
 * password for one account must never open the window on another's session.
 */
export async function markReauthenticated(ownerId: string): Promise<void> {
  const now = new Date();
  const session = await currentSession();
  if (!session || session.userId !== ownerId || !usable(session, now)) return;
  await prisma.session.update({
    where: { id: session.id },
    data: { reauthenticatedAt: now },
  });
}

/**
 * Whether this session re-entered the password within the window. No session,
 * an expired one or a deactivated account is never fresh.
 */
export async function hasRecentReauth(now: Date = new Date()): Promise<boolean> {
  const session = await currentSession();
  if (!session || !usable(session, now)) return false;
  return isReauthFresh(session.reauthenticatedAt, now);
}
