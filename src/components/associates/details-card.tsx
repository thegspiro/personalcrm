"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { DateField } from "@/components/form/date-field";
import { SubmitButton } from "@/components/form/submit-button";
import { useEditAction } from "@/components/form/use-action";
import { SectionCard, SectionEmpty } from "@/components/contacts/section-card";
import {
  ASSOCIATE_DETAIL_LIMITS,
  birthdayLine,
  hasAssociateDetails,
  placeLine,
  workLine,
  type AssociateDetails,
  type AssociateTextDetail,
} from "@/lib/associate-details";
import { methodLink } from "@/lib/contact-methods";
import { plainDateKey } from "@/lib/dates";
import { updateAssociateDetails } from "@/server/actions/details";

/**
 * The parts of a profile worth filling in before someone has one.
 *
 * Only what is known is listed: a column of blank rows would turn a person
 * mentioned in passing into a form to complete, which is what keeping them out
 * of the contact list is meant to avoid.
 */
export function DetailsCard({
  associateId,
  details,
  readOnly,
}: {
  associateId: string;
  details: AssociateDetails;
  readOnly: boolean;
}) {
  const edit = useEditAction();
  const [editing, setEditing] = React.useState(false);
  const known = hasAssociateDetails(details);

  if (readOnly && !known) return null;

  return (
    <SectionCard id="details" title="Details" icon="IdCard">
      {editing && !readOnly ? (
        <form
          action={edit(updateAssociateDetails, () => setEditing(false), "Saved")}
          className="grid gap-3"
        >
          <input type="hidden" name="id" value={associateId} />
          <DetailFields details={details} />
          <SubmitButton size="sm" className="h-11 sm:h-8">
            Save details
          </SubmitButton>
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="text-center text-xs text-muted-foreground hover:text-foreground"
          >
            Cancel
          </button>
        </form>
      ) : (
        <>
          {known ? (
            <DetailList details={details} />
          ) : (
            <SectionEmpty>
              Birthday, job, where they live, how to reach them. Whatever you add here fills in
              their profile if you track them later.
            </SectionEmpty>
          )}
          {readOnly ? null : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-11 justify-self-start sm:h-8"
              onClick={() => setEditing(true)}
            >
              {known ? "Edit details" : "Add details"}
            </Button>
          )}
        </>
      )}
    </SectionCard>
  );
}

function DetailList({ details }: { details: AssociateDetails }) {
  const rows: Array<{ label: string; value: string | null; href?: string | null }> = [
    { label: "Nickname", value: details.nickname },
    { label: "Pronouns", value: details.pronouns },
    { label: "Birthday", value: birthdayLine(details) },
    { label: "Work", value: workLine(details) },
    { label: "Lives in", value: placeLine(details) },
    { label: "Phone", value: details.phone, href: methodLink("mobile", details.phone ?? "").href },
    { label: "Email", value: details.email, href: methodLink("email", details.email ?? "").href },
  ];
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 px-1 text-sm">
      {rows.map((row) =>
        row.value ? (
          <React.Fragment key={row.label}>
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="min-w-0 break-words">
              {row.href ? (
                <a href={row.href} className="text-accent-11 underline-offset-2 hover:underline">
                  {row.value}
                </a>
              ) : (
                row.value
              )}
            </dd>
          </React.Fragment>
        ) : null,
      )}
    </dl>
  );
}

function DetailFields({ details }: { details: AssociateDetails }) {
  function text(name: AssociateTextDetail, label: string, extra?: React.ComponentProps<"input">) {
    return (
      <Field label={label} htmlFor={`details-${name}`}>
        <Input
          id={`details-${name}`}
          name={name}
          maxLength={ASSOCIATE_DETAIL_LIMITS[name]}
          defaultValue={details[name] ?? ""}
          // These are someone else's details, not the ones the browser holds
          // for whoever is typing.
          autoComplete="off"
          {...extra}
        />
      </Field>
    );
  }

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        {text("nickname", "Nickname")}
        {text("pronouns", "Pronouns")}
        {text("occupation", "Job")}
        {text("employer", "Company")}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {text("city", "City")}
        {text("region", "State")}
        {text("country", "Country")}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {text("phone", "Phone", { type: "tel" })}
        {text("email", "Email", { inputMode: "email", autoCapitalize: "none" })}
      </div>
      <DateField
        name="birthDate"
        idPrefix="details-birthDate"
        label="Birthday"
        defaultValue={details.birthDate ? plainDateKey(details.birthDate) : null}
        defaultPrecision={details.birthDate ? details.birthDatePrecision : "MONTH_DAY"}
        presets={[]}
        hint="You won't be reminded about it unless you track them."
      />
      {details.birthDate ? (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" name="clearBirthDate" value="true" className="size-4" />
          Remove the birthday
        </label>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Details don&apos;t record who told you. For something a friend shared in confidence, add a
        note instead.
      </p>
    </>
  );
}
