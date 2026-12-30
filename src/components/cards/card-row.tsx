"use client";

import * as React from "react";
import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { SubmitButton } from "@/components/form/submit-button";
import { TermSelect, type TermOption } from "@/components/form/term-select";
import { useAction } from "@/components/form/use-action";
import { updateCardAction } from "@/server/actions/cards";
import { CARD_NAME_MAX, CARD_TEXT_MAX, NO_CARD_TYPE_LABEL, UNREADABLE } from "@/lib/cards";
import type { Readable } from "@/server/services/cards";

/** Thumb-sized on a phone, compact beside a mouse. */
const BUTTON = "h-11 lg:h-8";

/**
 * One card in one year. Closed, it is a line: who it is for, what is left to
 * do, and Mark sent. Open, it adds this year's note beside last year's and
 * what has happened to them lately.
 *
 * The open part is hidden rather than unmounted, so closing a card never
 * throws away a note somebody was halfway through writing.
 *
 * Every form here sends only the keys it means to change. An unreadable note
 * or from line is shown as such with no input carrying its name, so saving
 * anything else on the card leaves the stored value exactly as it was. The
 * from line has its own form, so an unreadable note does not take it away. Sent, printed and
 * skipped are explicit buttons submitting "true" or "false": an unticked checkbox sends
 * nothing at all, which the action reads as "leave it".
 */

export interface CardRowItem {
  id: string;
  envelopeName: Readable;
  greetingName: Readable;
  cardTypeId: string | null;
  cardTypeLabel: string | null;
  mailable: boolean;
  hasArchivedMember: boolean;
  personalNote: Readable | null;
  /** This card's own from line; null means the account's is used. */
  fromLine: Readable | null;
  lastYearNote: Readable | null;
  /** Already formatted: "Alex: Moved to Arlington (August)". */
  lifeEvents: string[];
  printed: boolean;
  sent: boolean;
  skipped: boolean;
}

/** The one thing left to do, or that it is done. */
function progressOf(card: CardRowItem): { text: string; className: string } {
  const quiet = "text-muted-foreground";
  if (card.skipped) return { text: "Skipped this year", className: quiet };
  if (card.sent) return { text: "Sent", className: "text-[var(--success-11)]" };
  if (!card.mailable) return { text: "Needs an address", className: "text-[var(--warning-11)]" };
  return { text: card.printed ? "Ready to send" : "Label to print", className: quiet };
}

function readable(value: Readable): string | null {
  return "value" in value ? value.value : null;
}

export function CardRow({
  card,
  year,
  cardTypes,
  accountFromLine,
}: {
  card: CardRowItem;
  year: number;
  cardTypes: TermOption[];
  /** The account's from line, shown as the placeholder; null when unset or unreadable. */
  accountFromLine: string | null;
}) {
  const run = useAction();
  const [open, setOpen] = React.useState(false);
  const [changingType, setChangingType] = React.useState(false);
  const detailsId = `card-${card.id}-details`;
  const progress = progressOf(card);
  const headingId = `card-${card.id}-name`;
  const name = readable(card.envelopeName);
  const greeting = readable(card.greetingName);
  const note = card.personalNote === null ? "" : readable(card.personalNote);
  const fromLine = card.fromLine === null ? "" : readable(card.fromLine);
  // A type turned off since is not among the choices, so the select opens on
  // "No card type". The form is only ever saved on purpose, and says so.
  const typeTurnedOff = card.cardTypeId !== null && !cardTypes.some((term) => term.id === card.cardTypeId);

  function submit(successMessage: string, onDone?: () => void) {
    return (form: FormData) =>
      void run(() => updateCardAction(form), successMessage, onDone);
  }

  return (
    <li className="min-w-0">
      <article
        aria-labelledby={headingId}
        className={cn(
          "grid min-w-0 gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5",
          card.skipped && "opacity-70",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <div className="relative min-w-0 flex-1 py-0.5">
            <h3 id={headingId} className="min-w-0">
              {/* The button's hit area covers the line under the name as well. */}
              <button
                type="button"
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={() => setOpen((value) => !value)}
                className="flex w-full min-w-0 items-center gap-1.5 text-left text-sm font-semibold after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring"
              >
                <span className="truncate">
                  {name ?? <span className="italic text-muted-foreground">{UNREADABLE}</span>}
                </span>
                <ChevronDown
                  aria-hidden
                  className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")}
                />
              </button>
            </h3>
            <p className="truncate text-xs text-muted-foreground">
              <span className={cn("font-medium", progress.className)}>{progress.text}</span>
              {" · "}
              {card.cardTypeLabel ?? NO_CARD_TYPE_LABEL}
            </p>
          </div>
          {!card.skipped && !card.sent ? (
            <form action={submit("Marked sent")} className="shrink-0">
              <input type="hidden" name="id" value={card.id} />
              <input type="hidden" name="sent" value="true" />
              <SubmitButton
                size="sm"
                variant="subtle"
                className={BUTTON}
                aria-label={name === null ? undefined : `Mark sent: ${name}`}
              >
                Mark sent
              </SubmitButton>
            </form>
          ) : null}
        </div>

        <div id={detailsId} hidden={!open} className={open ? "grid min-w-0 gap-2.5 border-t border-border pt-2.5" : undefined}>
          <p className="truncate text-xs text-muted-foreground">
            {greeting !== null ? `Dear ${greeting}` : UNREADABLE}
          </p>

          {card.lifeEvents.length > 0 ? (
            <p className="rounded-lg bg-muted px-2.5 py-1.5 text-xs text-muted-foreground">
              Past year · {card.lifeEvents.join(" · ")}
            </p>
          ) : null}

          {note === null ? (
            <div className="grid gap-1.5">
              <p className="text-xs font-medium text-muted-foreground">Personal note</p>
              <p className="text-sm italic text-muted-foreground">{UNREADABLE}</p>
            </div>
          ) : (
            // Keyed by the stored note so the box re-mounts on the saved text
            // once the refresh lands, rather than resetting to what it mounted with.
            // Prefixed, because the from line is keyed the same way: with both empty
            // the two shared a key, and React drew the note twice on a re-render.
            <form key={`note:${note}`} action={submit("Saved")} className="grid gap-2">
              <input type="hidden" name="id" value={card.id} />
              <Field label="Personal note" htmlFor={`card-${card.id}-note`}>
                <Textarea
                  id={`card-${card.id}-note`}
                  name="personalNote"
                  rows={2}
                  maxLength={CARD_TEXT_MAX}
                  defaultValue={note}
                  placeholder="Add a personal note (optional)"
                />
              </Field>
              <div>
                <SubmitButton size="sm" variant="outline" className={BUTTON}>
                  Save note
                </SubmitButton>
              </div>
            </form>
          )}

          {fromLine === null ? (
            <div className="grid gap-1.5">
              <p className="text-xs font-medium text-muted-foreground">From line</p>
              <p className="text-sm italic text-muted-foreground">{UNREADABLE}</p>
            </div>
          ) : (
            // Keyed by the stored value, like the note. Empty submits clear it,
            // and the card is then signed with the account's from line.
            <form key={`from:${fromLine}`} action={submit("Saved")} className="flex min-w-0 flex-wrap items-end gap-2">
              <input type="hidden" name="id" value={card.id} />
              <Field
                label="From line"
                htmlFor={`card-${card.id}-from`}
                hint="Leave empty to sign it with your usual from line."
                className="min-w-0 flex-1"
              >
                <Input
                  id={`card-${card.id}-from`}
                  name="fromLine"
                  maxLength={CARD_NAME_MAX}
                  defaultValue={fromLine}
                  placeholder={accountFromLine ?? "From"}
                />
              </Field>
              <SubmitButton size="sm" variant="outline" className={BUTTON}>
                Save from line
              </SubmitButton>
            </form>
          )}

          <p className="border-l-2 border-border pl-2.5 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{year - 1}: </span>
            {card.lastYearNote === null
              ? "No personal note"
              : "value" in card.lastYearNote
                ? `“${card.lastYearNote.value}”`
                : UNREADABLE}
          </p>

          <div className="flex flex-wrap items-center gap-1.5">
            {card.mailable ? (
              <Badge variant="success">Address on file</Badge>
            ) : (
              <Badge variant="warning">No mailing address</Badge>
            )}
            {card.printed ? <Badge variant="muted">Label printed</Badge> : <Badge variant="outline">Label not printed</Badge>}
            {card.sent ? <Badge variant="success">Sent</Badge> : null}
            {card.skipped ? <Badge variant="muted">Skipped this year</Badge> : null}
            {card.hasArchivedMember ? <Badge variant="outline">Someone on this card is archived</Badge> : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {card.sent && !card.skipped ? (
              <form action={submit("Marked not sent")}>
                <input type="hidden" name="id" value={card.id} />
                <input type="hidden" name="sent" value="false" />
                <SubmitButton size="sm" variant="ghost" className={BUTTON}>
                  Undo sent
                </SubmitButton>
              </form>
            ) : null}
            {!card.mailable && !card.skipped ? (
              <Button asChild size="sm" variant="outline" className={BUTTON}>
                <Link href="/cards/recipients">Choose an address</Link>
              </Button>
            ) : null}
            {!card.skipped ? (
              <form action={submit(card.printed ? "Marked not printed" : "Marked printed")}>
                <input type="hidden" name="id" value={card.id} />
                <input type="hidden" name="printed" value={card.printed ? "false" : "true"} />
                <SubmitButton size="sm" variant="ghost" className={BUTTON}>
                  {card.printed ? "Undo printed" : "Mark label printed"}
                </SubmitButton>
              </form>
            ) : null}
            {!card.sent ? (
              <form action={submit(card.skipped ? "Included" : "Skipped this year")}>
                <input type="hidden" name="id" value={card.id} />
                <input type="hidden" name="skipped" value={card.skipped ? "false" : "true"} />
                <SubmitButton size="sm" variant="ghost" className={BUTTON}>
                  {card.skipped ? "Include" : "Skip this year"}
                </SubmitButton>
              </form>
            ) : null}
            {card.mailable && !card.skipped && name !== null ? (
              <Button asChild size="sm" variant="ghost" className={BUTTON}>
                <Link
                  href={`/cards/${year}/labels?cards=${card.id}`}
                  aria-label={`${card.printed ? "Reprint" : "Print"} label for ${name}`}
                >
                  {card.printed ? "Reprint label" : "Print label"}
                </Link>
              </Button>
            ) : null}
            {/* A sent card keeps the type it went out with. */}
            {!card.sent ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={BUTTON}
                aria-expanded={changingType}
                onClick={() => setChangingType((open) => !open)}
              >
                {changingType ? "Cancel" : "Change card"}
              </Button>
            ) : null}
          </div>

          {changingType && !card.sent ? (
            <form
              action={submit("Saved", () => setChangingType(false))}
              className="grid gap-2 rounded-lg border border-border/70 p-2.5"
            >
              <input type="hidden" name="id" value={card.id} />
              <TermSelect
                name="cardTypeId"
                id={`card-${card.id}-type`}
                label={`Card for ${year}`}
                terms={cardTypes}
                defaultValue={typeTurnedOff ? null : card.cardTypeId}
                placeholder={NO_CARD_TYPE_LABEL}
              />
              {typeTurnedOff ? (
                <p className="text-xs text-muted-foreground">
                  {card.cardTypeLabel ?? "Its card type"} has been turned off. Choose another, or none.
                </p>
              ) : null}
              <div>
                <SubmitButton size="sm" className={BUTTON}>Save card</SubmitButton>
              </div>
            </form>
          ) : null}
        </div>
      </article>
    </li>
  );
}
