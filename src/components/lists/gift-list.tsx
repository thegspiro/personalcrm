"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { displayName } from "@/lib/utils";
import { Icon } from "@/components/nav/icon";
import { Button } from "@/components/ui/button";
import { ContactPicker, type PickerContact } from "@/components/form/contact-picker";
import { SubmitButton } from "@/components/form/submit-button";
import type { TermOption } from "@/components/form/term-select";
import { useAddAction } from "@/components/form/use-action";
import { GiftSteps } from "@/components/gifts/gift-steps";
import { GiftFields, type GiftItem } from "@/components/contacts/sections/gifts";
import { formatMoney } from "@/lib/format";
import { formatPartialDate } from "@/lib/date-precision";
import { groupGifts } from "@/lib/gifts";
import { createGift, updateGift } from "@/server/actions/details";

/**
 * Every gift across everyone, on /gifts.
 *
 * The same form the contact page uses, because this is the page you are more
 * likely to be on when a gift stops being an idea and becomes something you
 * have bought.
 */

export interface GiftListItem extends GiftItem {
  contact: { id: string; firstName: string; lastName: string | null };
}

export function GiftList({ gifts, occasions }: { gifts: GiftListItem[]; occasions: TermOption[] }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
      {groupGifts(gifts).map((group) => (
        <section key={group.key} aria-labelledby={`gifts-${group.key}`} className="grid grid-cols-[minmax(0,1fr)] gap-2">
          <h3 id={`gifts-${group.key}`} className="text-sm font-semibold">
            {group.label}{" "}
            <span className="font-normal text-muted-foreground">({group.gifts.length})</span>
          </h3>
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
            {group.gifts.map((gift) => (
              <GiftRow key={gift.id} gift={gift} occasions={occasions} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/**
 * Adding a gift from the list itself.
 *
 * The person page has the same form without the first question, because there
 * the answer is the page.
 */
export function AddGift({
  contacts,
  occasions,
}: {
  contacts: PickerContact[];
  occasions: TermOption[];
}) {
  const add = useAddAction();
  const [open, setOpen] = React.useState(false);

  if (!open) {
    return (
      <Button type="button" className="h-11 w-full sm:w-auto sm:justify-self-start lg:h-10" onClick={() => setOpen(true)}>
        <Icon name="Plus" className="size-4" />
        Add a gift
      </Button>
    );
  }

  return (
    <section aria-label="Add a gift" className="rounded-xl border border-accent-8 bg-card p-3">
      <form action={add(createGift, () => setOpen(false), "Added")} className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
        <ContactPicker name="contactId" label="Who is it for?" contacts={contacts} multiple={false} required />
        <GiftFields formId="gift-new" occasions={occasions} />
        <div className="flex gap-2">
          <SubmitButton className="h-11 flex-1 lg:h-10">Add</SubmitButton>
          <Button type="button" variant="outline" className="h-11 lg:h-10" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        </div>
      </form>
    </section>
  );
}

function GiftRow({ gift, occasions }: { gift: GiftListItem; occasions: TermOption[] }) {
  const router = useRouter();
  const [editing, setEditing] = React.useState(false);

  async function save(form: FormData) {
    form.set("id", gift.id);
    const result = await updateGift(form);
    if (!result.ok) {
      toast.error(result.error ?? "Could not save.");
      return;
    }
    toast.success("Saved");
    setEditing(false);
    router.refresh();
  }

  if (editing) {
    return (
      <li className="rounded-xl border border-accent-8 bg-card p-3">
        <form action={save} className="grid gap-2.5">
          <GiftFields formId={`gift-${gift.id}`} occasions={occasions} gift={gift} />
          <SubmitButton size="sm">Save</SubmitButton>
        </form>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="mt-2 w-full text-center text-xs text-muted-foreground hover:text-foreground"
        >
          Cancel
        </button>
      </li>
    );
  }

  const price = formatMoney(gift.priceCents, gift.currency);
  return (
    <li className="rounded-xl border border-border bg-card px-3 py-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium">{gift.name}</p>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <Link href={`/people/${gift.contact.id}`} className="py-1 hover:text-foreground">
              {displayName(gift.contact)}
            </Link>
            {gift.status === "RESERVED" && gift.direction === "OUTGOING" ? <span>Set aside</span> : null}
            {gift.occasion ? <span>{gift.occasion.label}</span> : null}
            {price ? <span>{price}</span> : null}
            {gift.occurredOn ? <span>{formatPartialDate(gift.occurredOn, "DAY")}</span> : null}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setEditing(true)}
          aria-label={`Edit ${gift.name}`}
          className="-my-1 -mr-1.5 flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:size-8"
        >
          <Icon name="Pencil" className="size-4" />
        </button>
      </div>
      <GiftSteps gift={gift} />
    </li>
  );
}
