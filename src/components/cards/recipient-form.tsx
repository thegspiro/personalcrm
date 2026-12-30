"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/nav/icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { Field, Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/form/submit-button";
import { TermSelect, type TermOption } from "@/components/form/term-select";
import { ContactPicker, type PickerContact } from "@/components/form/contact-picker";
import { useAction, useEditAction } from "@/components/form/use-action";
import {
  addHouseholdRecipientAction,
  createRecipientAction,
  removeRecipientAction,
  updateRecipientAction,
} from "@/server/actions/cards";
import type { ActionResult } from "@/server/actions/helpers";
import type { RecipientRow } from "@/server/queries/cards";
import { CARD_NAME_MAX, CARD_TEXT_MAX, NO_CARD_TYPE_LABEL, UNREADABLE } from "@/lib/cards";
import type { Readable } from "@/server/services/cards";

/**
 * The standing card list: adding people, grouping them onto one envelope, and
 * correcting a recipient.
 *
 * The edit form follows the blanking rule the actions rely on: a field whose
 * stored value cannot be read is shown as unreadable and no input carries its
 * name, so the action never sees the key and leaves the ciphertext alone.
 * Nothing here says whether someone is already on a card — a person may be on
 * several, and saying so could point at a card the lock is hiding.
 */

/** Thumb-sized on a phone, compact beside a mouse. */
const BUTTON = "h-11 lg:h-8";

function readable(value: Readable | null): string | null {
  if (value === null) return "";
  return "value" in value ? value.value : null;
}

function formOf(entries: Record<string, string>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(entries)) form.set(key, value);
  return form;
}

/**
 * Both ways of adding, behind one button so the list comes first.
 *
 * Open from the start while the list is empty, since adding is then the only
 * thing to do. It stays open after an add, because a card list is built by
 * adding several in a row.
 */
export function AddToCardList({
  startOpen,
  contacts,
  cardTypes,
  households,
}: {
  startOpen: boolean;
  contacts: PickerContact[];
  cardTypes: TermOption[];
  households: { id: string; name: string }[];
}) {
  const [open, setOpen] = React.useState(startOpen);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <Button
        type="button"
        variant={open ? "outline" : "default"}
        className="h-11 w-full sm:w-auto sm:justify-self-start lg:h-10"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name={open ? "X" : "Plus"} className="size-4" />
        {open ? "Done adding" : "Add to the list"}
      </Button>
      {open ? (
        <>
          <RecipientAddForm contacts={contacts} cardTypes={cardTypes} />
          <HouseholdAddForm households={households} />
        </>
      ) : null}
    </div>
  );
}

export function RecipientAddForm({
  contacts,
  cardTypes,
}: {
  contacts: PickerContact[];
  cardTypes: TermOption[];
}) {
  const run = useAction();
  const router = useRouter();
  const [selected, setSelected] = React.useState<string[]>([]);
  const [each, setEach] = React.useState(false);

  async function add(form: FormData) {
    const ids = form.getAll("contactIds").filter((v): v is string => typeof v === "string");
    const cardTypeId = form.get("cardTypeId");
    if (!each || ids.length < 2) {
      await run(() => createRecipientAction(form), "Added to your card list");
      return;
    }
    // A card each: one create per person, stopping at the first refusal.
    let added = 0;
    let refusal: ActionResult<unknown> | null = null;
    for (const id of ids) {
      const one = formOf({ contactIds: id });
      if (typeof cardTypeId === "string") one.set("cardTypeId", cardTypeId);
      const result = await createRecipientAction(one);
      if (!result.ok) {
        refusal = result;
        break;
      }
      added += 1;
    }
    if (!refusal) {
      await run(async () => ({ ok: true }), `Added ${added} cards to your card list`);
      return;
    }
    // Those already added stay added: say how many, and show them.
    const detail = Object.values(refusal.fieldErrors ?? {});
    const why = detail.length > 0 ? detail.join(" ") : (refusal.error ?? "Something went wrong.");
    toast.error(added > 0 ? `Added ${added} of ${ids.length}, then stopped: ${why}` : why);
    if (added > 0) router.refresh();
  }

  return (
    <section aria-labelledby="cards-add-heading" className="rounded-xl border border-border bg-card p-4">
      <h3 id="cards-add-heading" className="text-sm font-semibold">
        Add people
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">
        Choose one person, or several to share one envelope. Names are suggested; you can change them after.
      </p>
      <form action={add} className="mt-3 grid gap-3">
        <ContactPicker
          name="contactIds"
          label="People on this card"
          contacts={contacts}
          required
          onSelectionChange={setSelected}
        />
        {selected.length > 1 ? (
          <fieldset className="grid min-w-0 gap-1.5">
            <legend className="text-xs font-medium text-muted-foreground">How many cards?</legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="cardsMode" checked={!each} onChange={() => setEach(false)} />
              One card for all of them
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="cardsMode" checked={each} onChange={() => setEach(true)} />
              A card each
            </label>
          </fieldset>
        ) : null}
        <TermSelect
          name="cardTypeId"
          id="cards-add-type"
          label="Usual card"
          terms={cardTypes}
          placeholder={NO_CARD_TYPE_LABEL}
        />
        <div>
          <SubmitButton size="sm" className={BUTTON}>Add to card list</SubmitButton>
        </div>
      </form>
    </section>
  );
}

export function HouseholdAddForm({ households }: { households: { id: string; name: string }[] }) {
  const run = useAction();
  if (households.length === 0) return null;
  return (
    <section aria-labelledby="cards-household-heading" className="rounded-xl border border-border bg-card p-4">
      <h3 id="cards-household-heading" className="text-sm font-semibold">
        Add a household
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">One card for everyone in it, in the household&apos;s order.</p>
      <form
        action={(form) => void run(() => addHouseholdRecipientAction(form), "Added to your card list")}
        className="mt-3 flex min-w-0 flex-wrap items-end gap-2"
      >
        <Field label="Household" htmlFor="cards-household" className="min-w-0 flex-1">
          <select
            id="cards-household"
            name="householdId"
            required
            defaultValue=""
            className="h-10 w-full rounded-lg border border-input bg-card px-3 text-sm"
          >
            <option value="" disabled>
              Choose a household
            </option>
            {households.map((household) => (
              <option key={household.id} value={household.id}>
                {household.name}
              </option>
            ))}
          </select>
        </Field>
        <SubmitButton size="sm" className={BUTTON}>Add household</SubmitButton>
      </form>
    </section>
  );
}

export function RecipientList({
  recipients,
  contacts,
  cardTypes,
}: {
  recipients: RecipientRow[];
  contacts: PickerContact[];
  cardTypes: TermOption[];
}) {
  return (
    <ul aria-label="Card list" className="grid grid-cols-[minmax(0,1fr)] gap-2">
      {recipients.map((recipient) => (
        <RecipientItem key={recipient.id} recipient={recipient} contacts={contacts} cardTypes={cardTypes} />
      ))}
    </ul>
  );
}

function RecipientItem({
  recipient,
  contacts,
  cardTypes,
}: {
  recipient: RecipientRow;
  contacts: PickerContact[];
  cardTypes: TermOption[];
}) {
  const run = useAction();
  const edit = useEditAction();
  const [editing, setEditing] = React.useState(false);
  const [changingPeople, setChangingPeople] = React.useState(false);
  const [changingType, setChangingType] = React.useState(false);

  const name = readable(recipient.envelopeName);
  const greeting = readable(recipient.greetingName);
  const notes = readable(recipient.notes);
  const label = name ?? "this card";
  // The choices are active types only. A usual type turned off since would
  // match none of them, the select would open on "No card type", and saving
  // the notes would clear it; so its key is sent only once asked to change.
  const typeTurnedOff =
    recipient.cardTypeId !== null && !cardTypes.some((term) => term.id === recipient.cardTypeId);
  const formId = `recipient-${recipient.id}`;

  // The query gives each address's text without its street (it is not behind
  // the label page's password re-entry); only the person's name is added here.
  const addressOptions = recipient.members.flatMap((member) =>
    member.addresses.map((address) => ({ id: address.id, text: `${member.name}: ${address.text}` })),
  );
  // The picker offers only unarchived people (and, while unlocked, private
  // ones). Someone already on the card who is archived would have no chip, so
  // saving would carry an id nobody can see or remove; offer them by name.
  const pickerContacts: PickerContact[] = [
    ...recipient.members
      .filter((member) => !contacts.some((contact) => contact.id === member.contactId))
      .map((member) => ({
        id: member.contactId,
        firstName: member.isArchived ? `${member.name} (archived)` : member.name,
        lastName: null,
      })),
    ...contacts,
  ];
  // A pointer the options do not cover is still offered, so saving another
  // field cannot clear it by accident.
  if (recipient.addressId && !addressOptions.some((option) => option.id === recipient.addressId)) {
    addressOptions.unshift({ id: recipient.addressId, text: "The current address" });
  }

  function remove() {
    if (!confirm(`Remove ${label} from your card list, with its cards in every year?`)) return;
    void run(() => removeRecipientAction(formOf({ id: recipient.id })), "Removed");
  }

  return (
    <li className="min-w-0">
      <article
        aria-labelledby={`${formId}-name`}
        className={cn(
          "grid min-w-0 gap-2 rounded-xl border bg-card px-3 py-2.5",
          editing ? "border-accent-8" : "border-border",
        )}
      >
        <div className="flex min-w-0 items-start gap-2">
          <div className="min-w-0 flex-1">
            <h3 id={`${formId}-name`} className="truncate text-sm font-medium">
              {name ?? <span className="italic text-muted-foreground">{UNREADABLE}</span>}
            </h3>
            <p className="truncate text-xs text-muted-foreground">
              {greeting !== null ? `Dear ${greeting}` : UNREADABLE}
            </p>
            {recipient.members.length > 0 ? (
              <p className="truncate text-xs text-muted-foreground">
                On this card: {recipient.members.map((member) => member.name).join(", ")}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">Nobody is on this card any more.</p>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="-my-1 -mr-1.5 size-11 shrink-0 lg:size-8"
            aria-expanded={editing}
            aria-label={editing ? `Cancel editing ${label}` : `Edit ${label}`}
            onClick={() => {
              setEditing((open) => !open);
              setChangingPeople(false);
              setChangingType(false);
            }}
          >
            <Icon name={editing ? "X" : "Pencil"} className="size-4" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={recipient.cardTypeLabel ? "default" : "muted"}>
            {recipient.cardTypeLabel ?? NO_CARD_TYPE_LABEL}
          </Badge>
          {recipient.mailable ? (
            <Badge variant="success">Address on file</Badge>
          ) : (
            <Badge variant="warning">No mailing address</Badge>
          )}
          {!recipient.isActive ? <Badge variant="muted">Off the list</Badge> : null}
          {recipient.hasArchivedMember ? <Badge variant="outline">Someone on this card is archived</Badge> : null}
        </div>

        {editing ? (
          <div className="grid gap-3 border-t border-border pt-3">
            <form action={edit(updateRecipientAction, () => setEditing(false), "Saved")} className="grid gap-2.5">
              <input type="hidden" name="id" value={recipient.id} />
              {name !== null ? (
                <Field label="Envelope name" htmlFor={`${formId}-envelope`}>
                  <Input
                    id={`${formId}-envelope`}
                    name="envelopeName"
                    required
                    maxLength={CARD_NAME_MAX}
                    defaultValue={name}
                  />
                </Field>
              ) : (
                <UnreadableField label="Envelope name" />
              )}
              {greeting !== null ? (
                <Field label="Greeting name" htmlFor={`${formId}-greeting`} hint="Who the card inside is addressed to.">
                  <Input
                    id={`${formId}-greeting`}
                    name="greetingName"
                    required
                    maxLength={CARD_NAME_MAX}
                    defaultValue={greeting}
                  />
                </Field>
              ) : (
                <UnreadableField label="Greeting name" />
              )}
              {typeTurnedOff && !changingType ? (
                <div className="grid gap-1.5">
                  <Label>Usual card</Label>
                  <p className="text-sm text-muted-foreground">
                    {recipient.cardTypeLabel ?? "A card type"} (turned off)
                  </p>
                  <div>
                    <Button type="button" variant="ghost" size="sm" className={BUTTON} onClick={() => setChangingType(true)}>
                      Choose another card
                    </Button>
                  </div>
                </div>
              ) : (
                <TermSelect
                  name="cardTypeId"
                  id={`${formId}-type`}
                  label="Usual card"
                  terms={cardTypes}
                  defaultValue={typeTurnedOff ? null : recipient.cardTypeId}
                  placeholder={NO_CARD_TYPE_LABEL}
                />
              )}
              <Field
                label="Mailing address"
                htmlFor={`${formId}-address`}
                hint={addressOptions.length === 0 ? "Add an address on a person's page to mail this card." : undefined}
              >
                <select
                  id={`${formId}-address`}
                  name="addressId"
                  defaultValue={recipient.addressId ?? ""}
                  className="h-10 w-full rounded-lg border border-input bg-card px-3 text-sm"
                >
                  <option value="">No address</option>
                  {addressOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.text}
                    </option>
                  ))}
                </select>
              </Field>
              {notes !== null ? (
                <Field label="Notes" htmlFor={`${formId}-notes`}>
                  <Textarea
                    id={`${formId}-notes`}
                    name="notes"
                    rows={2}
                    maxLength={CARD_TEXT_MAX}
                    defaultValue={notes}
                  />
                </Field>
              ) : (
                <UnreadableField label="Notes" />
              )}
              {changingPeople ? (
                <ContactPicker
                  name="contactIds"
                  label="People on this card"
                  contacts={pickerContacts}
                  defaultSelected={recipient.members.map((member) => member.contactId)}
                  required
                />
              ) : (
                <div>
                  <Button type="button" variant="ghost" size="sm" className={BUTTON} onClick={() => setChangingPeople(true)}>
                    Change who&apos;s on this card
                  </Button>
                </div>
              )}
              <div>
                <SubmitButton size="sm" className={BUTTON}>Save</SubmitButton>
              </div>
            </form>

            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <form
                action={(form) =>
                  void run(
                    () => updateRecipientAction(form),
                    recipient.isActive ? "Taken off the list" : "Back on the list",
                  )
                }
              >
                <input type="hidden" name="id" value={recipient.id} />
                <input type="hidden" name="isActive" value={recipient.isActive ? "false" : "true"} />
                <SubmitButton size="sm" variant="outline" className={BUTTON}>
                  {recipient.isActive ? "Take off the list" : "Put back on the list"}
                </SubmitButton>
              </form>
              <Button type="button" size="sm" variant="ghost" className={cn(BUTTON, "text-destructive")} onClick={remove}>
                Remove
              </Button>
            </div>
            {recipient.isActive ? (
              <p className="text-xs text-muted-foreground">
                Taking someone off the list keeps their past cards; removing deletes them.
              </p>
            ) : null}
          </div>
        ) : null}
      </article>
    </li>
  );
}

function UnreadableField({ label }: { label: string }) {
  return (
    <div className="grid gap-1.5">
      <Label>{label}</Label>
      <p className="text-sm italic text-muted-foreground">{UNREADABLE}</p>
    </div>
  );
}
