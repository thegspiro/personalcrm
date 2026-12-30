"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Archive, BellOff, EyeOff, Heart, HeartHandshake, History, Mail, MoreVertical, Pencil, Phone, Plus, Star, Trash2 } from "lucide-react";
import { cn, displayName, initialsOf } from "@/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LogInteractionSheet } from "./log-interaction";
import type { RenderableField } from "@/components/custom-fields/field-renderer";
import type { TermOption } from "@/components/form/term-select";
import type { PickerContact } from "@/components/form/contact-picker";
import type { PlaceSuggestion } from "@/components/form/place-picker";
import { cadenceMessage, termColorClasses } from "@/lib/format";
import { methodLink } from "@/lib/contact-methods";
import { cadenceLabel } from "@/lib/cadence";
import { formatPartialDate, type DatePrecision } from "@/lib/date-precision";
import type { PlainDate } from "@/lib/dates";
import { deleteContact, patchContact, setContactArchived, setPartner, snoozeContact } from "@/server/actions/contacts";
import { createRecipientAction } from "@/server/actions/cards";
import { markAsRomantic } from "@/server/actions/dating";
import { setPrivate } from "@/server/actions/privacy";

const STATUS_STYLES: Record<string, string> = {
  overdue: "bg-destructive/12 text-destructive-11",
  "due-soon": "bg-[color-mix(in_oklab,var(--warning)_18%,transparent)] text-[var(--warning-11)]",
  ok: "bg-muted text-muted-foreground",
};

/** Thumb-sized on a phone, compact beside a mouse. */
const ACTION_SIZE = "h-11 px-3.5 lg:h-8 lg:px-3";

export function ContactHeader({
  contact,
  cadence,
  interactionTypes,
  contacts,
  interactionFields = [],
  places = [],
  placesTruncated = false,
  allergySummary,
  datingAvailable = false,
  callHref = null,
}: {
  contact: {
    id: string;
    firstName: string;
    lastName: string | null;
    nickname: string | null;
    pronouns: string | null;
    avatarPath: string | null;
    occupation: string | null;
    employer: string | null;
    city: string | null;
    region: string | null;
    country: string | null;
    summary: string | null;
    isFavorite: boolean;
    isArchived: boolean;
    isRomantic: boolean;
    isPartner: boolean;
    isPrivate: boolean;
    cadenceDays: number | null;
    birthDate: PlainDate | null;
    birthDatePrecision: DatePrecision;
    category: { label: string; icon: string | null; color: string | null } | null;
    /** The method marked primary, if any — shown so it is one tap away. */
    primaryMethod: { value: string; slug: string | null } | null;
  };
  cadence: { status: string; message: string | null; lastSeen: string | null };
  interactionTypes: TermOption[];
  contacts: PickerContact[];
  /** Your own interaction fields, for the log sheet. */
  interactionFields?: RenderableField[];
  /** Places you have already been, for the log sheet's "Where" box. */
  places?: PlaceSuggestion[];
  placesTruncated?: boolean;
  allergySummary?: string | null;
  /**
   * Whether the dating module may be shown at all — the module is on and the
   * privacy lock is open. Defaults to closed: a control that decides who is
   * treated as romantic should be absent when in doubt, not present.
   */
  datingAvailable?: boolean;
  /** A `tel:` link for the Call button; absent when nothing on file dials. */
  callHref?: string | null;
}) {
  const router = useRouter();
  const [logging, setLogging] = React.useState(false);
  const addingToCards = React.useRef(false);

  async function run(action: () => Promise<{ ok: boolean; error?: string }>, message: string) {
    const result = await action();
    if (!result.ok) {
      toast.error(result.error ?? "Something went wrong.");
      return;
    }
    toast.success(message);
    router.refresh();
  }

  const primaryLink = methodLink(
    contact.primaryMethod?.slug ?? null,
    contact.primaryMethod?.value ?? "",
  );

  const subtitle = [
    contact.occupation && contact.employer
      ? `${contact.occupation} at ${contact.employer}`
      : contact.occupation || contact.employer,
    // City, region and country read as one place, so they join with commas
    // inside the single subtitle segment rather than each becoming their own.
    [contact.city, contact.region, contact.country].filter(Boolean).join(", "),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex min-w-0 items-start gap-3">
        <Avatar className="size-16 shrink-0 text-lg">
          {contact.avatarPath ? <AvatarImage src={contact.avatarPath} alt="" /> : null}
          <AvatarFallback>{initialsOf(contact.firstName, contact.lastName)}</AvatarFallback>
        </Avatar>

        <div className="min-w-0 flex-1 pt-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="min-w-0 truncate text-lg font-semibold tracking-tight">
              {displayName(contact)}
            </h2>
            {contact.isFavorite ? (
              <Star className="size-4 shrink-0 fill-[var(--warning)] text-[var(--warning)]" />
            ) : null}
          </div>

          {contact.nickname || contact.pronouns ? (
            <p className="text-xs text-muted-foreground">
              {[contact.nickname ? `“${contact.nickname}”` : null, contact.pronouns]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}
          {subtitle ? <p className="truncate text-xs text-muted-foreground">{subtitle}</p> : null}

          {/* The number you came here for, above the fold and pressable. The
              alternative is scrolling past six sections to reach it. */}
          {primaryLink.href ? (
            <a
              href={primaryLink.href}
              className="mt-0.5 inline-flex max-w-full items-center gap-1 truncate text-xs font-medium text-accent-11 underline-offset-2 hover:underline"
            >
              {contact.primaryMethod?.value}
            </a>
          ) : contact.primaryMethod ? (
            <p className="truncate text-xs text-muted-foreground">{contact.primaryMethod.value}</p>
          ) : null}

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {contact.category ? (
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[11px] font-medium",
                  termColorClasses(contact.category.color),
                )}
              >
                {contact.category.label}
              </span>
            ) : null}
            {contact.isPartner ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent-3 px-2 py-0.5 text-[11px] font-medium text-accent-11">
                <HeartHandshake className="size-3" />
                Partner
              </span>
            ) : null}
            {cadence.message ? (
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[11px] font-medium",
                  STATUS_STYLES[cadence.status] ?? "bg-muted text-muted-foreground",
                )}
              >
                {cadence.message}
              </span>
            ) : null}
            {contact.isArchived ? (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                Archived
              </span>
            ) : null}
            {contact.isPrivate ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent-3 px-2 py-0.5 text-[11px] font-medium text-accent-11">
                <EyeOff className="size-3" />
                Private
              </span>
            ) : null}
            {allergySummary ? (
              <a href="#allergies" className="rounded-full bg-destructive/12 px-2 py-0.5 text-[11px] font-medium text-destructive-11">
                Allergies: {allergySummary}
              </a>
            ) : null}
          </div>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Contact actions">
              <MoreVertical className="size-[18px]" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem asChild>
              <Link href={`/people/${contact.id}/edit`}>
                <Pencil />
                Edit details
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href={`/people/${contact.id}/backfill`}>
                <History />
                Backfill history
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                void run(
                  () => patchContact(contact.id, { isFavorite: !contact.isFavorite }),
                  contact.isFavorite ? "Removed from favorites" : "Added to favorites",
                )
              }
            >
              <Star />
              {contact.isFavorite ? "Remove favorite" : "Make favorite"}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                void run(
                  () => setPartner(contact.id, !contact.isPartner),
                  contact.isPartner
                    ? "No longer marked as your partner"
                    : "Marked as your partner. No more reminders to reach out.",
                )
              }
            >
              <HeartHandshake />
              {contact.isPartner ? "Not my partner" : "This is my partner"}
            </DropdownMenuItem>
            {/* Only the way in. Leaving the pipeline is "Just a friend" in the
                dating section itself, which is on screen whenever this person
                is already romantic — two controls for one flag would drift.
                Gated on the module as a whole rather than on this person, so a
                label reading either way cannot disclose who is romantic while
                the lock is closed.

                Not offered on an archived contact: the pipeline excludes
                archived people, so the flag would be set, the toast would say
                they had been added, and they would not appear. Restore them
                first — which is what archiving is the opposite of. */}
            {datingAvailable && !contact.isRomantic && !contact.isArchived ? (
              <DropdownMenuItem
                onSelect={() =>
                  void run(() => markAsRomantic(contact.id), "Added to your dating pipeline")
                }
              >
                <Heart />
                Dating or interested
              </DropdownMenuItem>
            ) : null}

            {/* Always offered, and never labelled with whether this person is
                already on a card: they may be on several, and while the lock
                is closed "already added" could point at a hidden card. */}
            <DropdownMenuItem
              onSelect={() => {
                // One recipient per tap: a second tap while the first is in
                // flight would create a second card.
                if (addingToCards.current) return;
                addingToCards.current = true;
                const form = new FormData();
                form.set("contactIds", contact.id);
                void createRecipientAction(form)
                  .then((result) => {
                    if (!result.ok) {
                      const detail = Object.values(result.fieldErrors ?? {});
                      toast.error(detail.length > 0 ? detail.join(" ") : (result.error ?? "Could not add."));
                      return;
                    }
                    toast.success("Added to your card list");
                    router.push("/cards/recipients");
                  })
                  .finally(() => {
                    addingToCards.current = false;
                  });
              }}
            >
              <Mail />
              Add to card list
            </DropdownMenuItem>

            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() =>
                void run(
                  () => setPrivate("contact", contact.id, !contact.isPrivate),
                  contact.isPrivate ? "Visible again" : "Marked private",
                )
              }
            >
              <EyeOff />
              {contact.isPrivate ? "Remove private mark" : "Mark private"}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                void run(
                  () => setContactArchived(contact.id, !contact.isArchived),
                  contact.isArchived ? "Restored" : "Archived",
                )
              }
            >
              <Archive />
              {contact.isArchived ? "Restore" : "Archive"}
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => {
                if (!confirm(`Delete ${displayName(contact)} and everything logged about them?`)) {
                  return;
                }
                void deleteContact(contact.id).then((result) => {
                  if (!result.ok) {
                    toast.error(result.error ?? "Could not delete.");
                    return;
                  }
                  toast.success("Deleted");
                  router.push("/people");
                  router.refresh();
                });
              }}
            >
              <Trash2 />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {contact.summary ? <p className="text-sm text-muted-foreground">{contact.summary}</p> : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className={ACTION_SIZE} onClick={() => setLogging(true)}>
          <Plus />
          Log interaction
        </Button>
        {callHref ? (
          <Button asChild size="sm" variant="outline" className={ACTION_SIZE}>
            <a href={callHref}>
              <Phone />
              Call
            </a>
          </Button>
        ) : null}
        {/* Only with a cadence in force: without one, or for a partner, there is
            no reminder to put off. */}
        {contact.cadenceDays && !contact.isPartner ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" className={ACTION_SIZE}>
                <BellOff />
                Snooze
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>Snooze reminders</DropdownMenuLabel>
              {[7, 30, 90].map((days) => (
                <DropdownMenuItem
                  key={days}
                  onSelect={() =>
                    void run(() => snoozeContact(contact.id, days), `Snoozed ${days} days`)
                  }
                >
                  {days} days
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <Button asChild size="sm" variant="outline" className={ACTION_SIZE}>
          <Link href={`/people/${contact.id}/backfill`}>
            <History />
            Backfill
          </Link>
        </Button>
        <span className="text-xs text-muted-foreground">
          {cadence.lastSeen ?? "Nothing logged yet"}
          {contact.cadenceDays && !contact.isPartner ? ` · ${cadenceLabel(contact.cadenceDays)}` : ""}
        </span>
      </div>

      {contact.birthDate ? (
        <p className="text-xs text-muted-foreground">
          Birthday {formatPartialDate(contact.birthDate, contact.birthDatePrecision)}
        </p>
      ) : null}

      <LogInteractionSheet
        open={logging}
        onOpenChange={setLogging}
        contacts={contacts}
        types={interactionTypes}
        defaultContactIds={[contact.id]}
        customFields={interactionFields}
        places={places}
        placesTruncated={placesTruncated}
      />
    </div>
  );
}
