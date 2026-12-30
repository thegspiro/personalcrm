import "server-only";
import type { TaxonomyKind } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/server/db/client";
import { getUserContext } from "@/server/user/context";
import {
  formatLocalDateTime,
  instantInTz,
  localDateTimeInTz,
  parseLocalDateTime,
} from "@/lib/date-time-input";
import { parsePlainDate, plainDateToDb } from "@/lib/dates";
import { normalizeToPrecision, type DatePrecision } from "@/lib/date-precision";

/** What every server action returns, so forms can render errors uniformly. */
export interface ActionResult<T = void> {
  ok: boolean;
  error?: string;
  /** Seconds before a rate-limited action may be attempted again. */
  retryAfterSeconds?: number;
  fieldErrors?: Record<string, string>;
  data?: T;
}

export function ok<T>(data?: T): ActionResult<T> {
  return { ok: true, data };
}

export function fail(error: string, retryAfterSeconds?: number): ActionResult<never> {
  return { ok: false, error, retryAfterSeconds };
}

export function fieldError(field: string, message: string): ActionResult<never> {
  return {
    ok: false,
    error: "Please check the highlighted fields.",
    fieldErrors: { [field]: message },
  };
}

export function invalid(error: z.ZodError): ActionResult<never> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".");
    if (key && !fieldErrors[key]) fieldErrors[key] = issue.message;
  }
  return { ok: false, error: "Please check the highlighted fields.", fieldErrors };
}

/** The signed-in user's id and timezone, for scoping every query. */
export async function owner(): Promise<{ ownerId: string; timezone: string }> {
  const { user, timezone } = await getUserContext();
  return { ownerId: user.id, timezone };
}

/**
 * Whether this account administers the installation.
 *
 * Almost everything here is owner-scoped, so who you are is answered by
 * `ownerId` and this is not needed. It is for the few settings that belong to
 * the *instance* rather than to a person — where one member's change reaches
 * every other account, and owner scoping has nothing to bite on.
 *
 * The first-run account is `ADMIN`; anyone who signs up afterwards is `MEMBER`.
 */
export async function isAdmin(): Promise<boolean> {
  const { user } = await getUserContext();
  return user.role === "ADMIN";
}

// --- form parsing ----------------------------------------------------------

export function str(form: FormData, key: string): string | undefined {
  const value = form.get(key);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

export function num(form: FormData, key: string): number | undefined {
  const raw = str(form, key);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function bool(form: FormData, key: string): boolean {
  const value = form.get(key);
  return value === "true" || value === "on" || value === "1";
}

export function strList(form: FormData, key: string): string[] {
  return form
    .getAll(key)
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * A DateTime the user picked, e.g. when an interaction happened.
 *
 * `DateTimeField` submits a wall clock with no zone — `2026-12-03T19:30` — and
 * that is read in `timeZone`, the account's. It used to go to `new Date()`,
 * which reads it in the *server's* zone: on a container left at UTC, half past
 * seven in the evening in New York was stored as half past two that afternoon,
 * and near midnight it was a different day, which is what an end date and the
 * cadence are counted from. Invariant 2 — the account's zone, never
 * `process.env.TZ`.
 *
 * A value that names its own offset (`…Z`, `…+02:00`) is an instant already
 * and is taken as one.
 *
 * `existing` is what an edit is replacing. A wall clock says less than an
 * instant does — it has no seconds, and in the hour the clocks go back it
 * names two moments — so a form that sends back the clock the stored value
 * already reads as has not changed the time, and the stored instant is kept
 * whole. Otherwise retitling something from the second 1:30 of that night
 * would move it to the first.
 */
export function instant(
  form: FormData,
  key: string,
  timeZone: string,
  existing?: Date | null,
): Date | undefined {
  const raw = str(form, key);
  if (!raw) return undefined;
  const local = parseLocalDateTime(raw);
  if (local && existing) {
    const shown = localDateTimeInTz(existing, timeZone);
    if (shown && formatLocalDateTime(shown) === formatLocalDateTime(local)) return existing;
  }
  const parsed = local ? instantInTz(local, timeZone) : new Date(raw);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export const DATE_PRECISIONS = ["DAY", "MONTH", "YEAR", "MONTH_DAY"] as const;

export interface PartialDateInput {
  date: Date;
  precision: DatePrecision;
}

/**
 * Read a `DateField` from a form: a `YYYY-MM-DD` anchor plus its precision.
 *
 * The anchor is normalised to the precision before storage, so "March 2019"
 * always lands on 2019-03-01 no matter which day the picker happened to have
 * selected when the precision was changed.
 */
export function partialDate(
  form: FormData,
  key: string,
  precisionKey = `${key}Precision`,
): PartialDateInput | undefined {
  const raw = str(form, key);
  if (!raw) return undefined;

  const parsed = parsePlainDate(raw);
  if (!parsed) return undefined;

  const rawPrecision = str(form, precisionKey) ?? "DAY";
  const precision = (DATE_PRECISIONS as readonly string[]).includes(rawPrecision)
    ? (rawPrecision as DatePrecision)
    : "DAY";

  return { date: plainDateToDb(normalizeToPrecision(parsed, precision)), precision };
}

/** A plain calendar date with no precision attached, e.g. a task due date. */
export function plainDate(form: FormData, key: string): Date | undefined {
  const raw = str(form, key);
  if (!raw) return undefined;
  const parsed = parsePlainDate(raw);
  return parsed ? plainDateToDb(parsed) : undefined;
}

/**
 * Read a taxonomy term id out of a form, refusing one that is not this
 * account's — or is the right id under the wrong kind.
 *
 * Every action here is a public POST endpoint, so an unchecked id goes to the
 * database as-is and renders the row with a label that was never theirs to use.
 * `updateInteraction` was found with exactly this hole; `planFields` was
 * written without it. Empty means no term, which is not an error; an id that
 * does not resolve is, rather than a silent drop, because it is either
 * somebody else's row or a stale form and both deserve to be said out loud.
 */
export async function termFromForm(
  ownerId: string,
  form: FormData,
  key: string,
  kind: TaxonomyKind,
): Promise<{ ok: true; id: string | null } | { ok: false }> {
  const id = str(form, key);
  if (!id) return { ok: true, id: null };

  const term = await prisma.taxonomyTerm.findFirst({
    where: { id, ownerId, kind },
    select: { id: true },
  });
  return term ? { ok: true, id } : { ok: false };
}

export const UNKNOWN_TERM = "That type isn't one of yours.";
