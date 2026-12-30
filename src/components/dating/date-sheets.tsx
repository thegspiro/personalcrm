"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { DateField, DateTimeField } from "@/components/form/date-field";
import { RatingInput } from "@/components/form/rating-input";
import { SubmitButton } from "@/components/form/submit-button";
import { TermChips, type TermOption } from "@/components/form/term-select";
import { useAccountTimezone } from "@/components/providers/account-timezone";
import { useAction } from "@/components/form/use-action";
import { diffPlainDays, todayInTz, type PlainDate } from "@/lib/dates";
import { planInstant } from "@/lib/plan-time";
import { createDateEntry } from "@/server/actions/dating";
import { completePlan, createPlan, schedulePlan } from "@/server/actions/details";

export interface SheetPerson {
  id: string;
  firstName: string;
}

/** A plan that is becoming a date. */
export interface PlanToLog {
  id: string;
  title: string;
  location: string | null;
  day: PlainDate | null;
  startMinute: number | null;
  activityTypeId: string | null;
}

const NOON = 12 * 60;

/**
 * When a planned date happened, as a starting point the form lets you change.
 *
 * A plan with a day and no time is put at noon rather than midnight, the way
 * quick add files a day-only entry. One for today is being written up as it ends,
 * so that says now, and nothing is ever put in the future.
 */
function plannedWhen(plan: PlanToLog | null, timeZone: string | null): Date | null {
  // Null leaves the field on its own default, which is now.
  if (!plan?.day || !timeZone) return null;
  const isToday = diffPlainDays(plan.day, todayInTz(timeZone)) === 0;
  if (isToday && plan.startMinute === null) return null;
  const at = planInstant(plan.day, plan.startMinute ?? NOON, timeZone);
  return at.getTime() > Date.now() ? null : at;
}

/**
 * "How did it go?" — the short form of logging a date.
 *
 * What is worth answering on the way home comes first. When, where and what are
 * already known for a planned date, so they sit folded underneath, still
 * submitted and still correctable. The full form stays on the person's page.
 */
export function LogDateSheet({
  open,
  onOpenChange,
  person,
  plan,
  activityTypes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  person: SheetPerson;
  plan: PlanToLog | null;
  activityTypes: TermOption[];
}) {
  // Held here rather than in the form: closing the sheet unmounts the form,
  // and the refresh `useAction` starts from an effect would go with it.
  const run = useAction();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="lg:mx-auto lg:max-w-lg">
        {/* Mounted with the sheet, so reopening it starts from the plan again
            rather than from what was typed for somebody else. */}
        {open ? (
          <LogDateForm
            person={person}
            plan={plan}
            activityTypes={activityTypes}
            close={() => onOpenChange(false)}
            run={run}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function LogDateForm({
  person,
  plan,
  activityTypes,
  close,
  run,
}: {
  person: SheetPerson;
  plan: PlanToLog | null;
  activityTypes: TermOption[];
  close: () => void;
  run: ReturnType<typeof useAction>;
}) {
  const timeZone = useAccountTimezone();
  const id = React.useId();
  const [asHangout, setAsHangout] = React.useState(false);

  async function submit(form: FormData) {
    form.set("contactId", person.id);
    if (plan) form.set("planId", plan.id);
    if (await run(() => createDateEntry(form), "Date logged")) close();
  }

  async function hangout(entered: FormData) {
    if (!plan || asHangout) return;
    setAsHangout(true);
    const form = new FormData();
    form.set("id", plan.id);
    // What a hangout has room for. The privacy choice above all: dropping it
    // would leave visible something just marked to be hidden.
    for (const name of ["occurredAt", "notes", "isPrivate"]) {
      const value = entered.get(name);
      if (value) form.set(name, value);
    }
    if (await run(() => completePlan(form), "Marked done")) close();
    else setAsHangout(false);
  }

  const details = (
    <div className="grid gap-3.5">
      <DateTimeField name="occurredAt" label="When" defaultValue={plannedWhen(plan, timeZone)} />
      <Field label="Where" htmlFor={`${id}-venue`}>
        <Input
          id={`${id}-venue`}
          name="venue"
          maxLength={191}
          defaultValue={plan?.location ?? ""}
          placeholder="Northside Social"
        />
      </Field>
      <TermChips
        name="activityTypeId"
        label="What did you do?"
        terms={activityTypes}
        defaultValue={plan?.activityTypeId}
      />
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" name="isPrivate" value="true" className="size-4" />
        Hide this behind the privacy lock
      </label>
    </div>
  );

  return (
    <form action={submit} className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <SheetTitle>How did it go with {person.firstName}?</SheetTitle>
        <SheetDescription>
          {plan ? `${plan.title}. ` : ""}Every answer is optional.
        </SheetDescription>
      </SheetHeader>

      <SheetBody className="grid content-start gap-3.5">
        <RatingInput name="rating" label="How was it?" />
        <RatingInput name="chemistry" label="Chemistry" />
        <fieldset className="grid gap-1.5">
          <legend className="mb-1.5 text-sm font-medium">Would you do this again?</legend>
          <div className="grid grid-cols-2 gap-2">
            {[
              { value: "true", label: "Yes" },
              { value: "false", label: "No" },
            ].map((option) => (
              <label
                key={option.value}
                className="flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-border text-sm has-[:checked]:border-accent-8 has-[:checked]:bg-accent-3 has-[:checked]:text-accent-11"
              >
                <input type="radio" name="wouldDoAgain" value={option.value} />
                {option.label}
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="Notes" htmlFor={`${id}-notes`}>
          <Textarea
            id={`${id}-notes`}
            name="notes"
            rows={2}
            placeholder="What did you talk about? How did it feel?"
          />
        </Field>
        <Field label="Remember for next time" htmlFor={`${id}-next`}>
          <Textarea
            id={`${id}-next`}
            name="nextTimeNotes"
            rows={2}
            placeholder="Shown to you before your next date with them."
          />
        </Field>

        {plan ? (
          <details className="rounded-lg border border-border/70 px-3">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium">
              Change when, where or what you did
            </summary>
            <div className="pb-3">{details}</div>
          </details>
        ) : (
          details
        )}

        {plan ? (
          <button
            type="button"
            disabled={asHangout}
            onClick={(event) => {
              const form = event.currentTarget.form;
              if (form) void hangout(new FormData(form));
            }}
            className="group grid min-h-11 content-center text-left text-sm text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <span className="underline-offset-2 group-hover:underline">
              Not a date? Save it as a hangout instead
            </span>
            <span className="text-xs">Keeps the time, your notes and the privacy choice.</span>
          </button>
        ) : null}
      </SheetBody>

      <SheetFooter>
        <Button type="button" variant="outline" size="lg" className="text-sm" onClick={close}>
          Cancel
        </Button>
        <SubmitButton size="lg" className="flex-1 text-sm">
          Log date
        </SubmitButton>
      </SheetFooter>
    </form>
  );
}

export interface PlanIdea {
  id: string;
  title: string;
  contactId: string | null;
}

/**
 * Planning the next one, without leaving the list of people.
 *
 * Either one of the ideas already saved, which gets a day, or something new. A
 * day is optional for something new: without one it joins the date ideas.
 */
export function PlanDateSheet({
  open,
  onOpenChange,
  person,
  ideas,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  person: SheetPerson;
  ideas: PlanIdea[];
}) {
  const run = useAction();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="lg:mx-auto lg:max-w-lg">
        {open ? (
          <PlanDateForm
            person={person}
            ideas={ideas}
            close={() => onOpenChange(false)}
            run={run}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function PlanDateForm({
  person,
  ideas,
  close,
  run,
}: {
  person: SheetPerson;
  ideas: PlanIdea[];
  close: () => void;
  run: ReturnType<typeof useAction>;
}) {
  const id = React.useId();
  const [ideaId, setIdeaId] = React.useState("");

  async function submit(form: FormData) {
    form.set("contactId", person.id);
    const picked = ideas.find((idea) => idea.id === ideaId);
    let done: boolean;
    if (picked) {
      form.set("id", picked.id);
      // An idea for anyone stays on the list; this evening is a copy of it.
      if (picked.contactId === null) form.set("keepInList", "true");
      done = await run(() => schedulePlan(form), "Planned");
    } else {
      const day = form.get("plannedFor");
      form.set("status", day ? "PLANNED" : "OPEN");
      done = await run(() => createPlan(form), day ? "Planned" : "Saved to date ideas");
    }
    if (done) close();
  }

  return (
    <form action={submit} className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <SheetTitle>Plan something with {person.firstName}</SheetTitle>
        <SheetDescription>
          Pick a day and it moves to Coming up. You can add the rest later.
        </SheetDescription>
      </SheetHeader>

      <SheetBody className="grid content-start gap-3.5">
        {ideas.length > 0 ? (
          <Field label="From your date ideas" htmlFor={`${id}-idea`}>
            <select
              id={`${id}-idea`}
              value={ideaId}
              onChange={(event) => setIdeaId(event.target.value)}
              className="h-11 w-full rounded-lg border border-input bg-card px-3 text-sm"
            >
              <option value="">Something new</option>
              {ideas.map((idea) => (
                <option key={idea.id} value={idea.id}>
                  {idea.title}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {ideaId === "" ? (
          <>
            <Field label="What do you want to do?" htmlFor={`${id}-title`}>
              <Input
                id={`${id}-title`}
                name="title"
                required
                maxLength={191}
                placeholder="Late showing at the Alamo"
              />
            </Field>
            <Field label="Where" htmlFor={`${id}-location`}>
              <Input id={`${id}-location`} name="location" maxLength={191} />
            </Field>
          </>
        ) : null}
        <DateField
          name="plannedFor"
          idPrefix={`${id}-plannedFor`}
          label="Which day?"
          allowPrecision={false}
          presets={["today"]}
          required={ideaId !== ""}
        />
        <Field label="Start time" htmlFor={`${id}-time`} hint="Only used once a day is set.">
          <Input id={`${id}-time`} name="plannedStartTime" type="time" />
        </Field>
      </SheetBody>

      <SheetFooter>
        <Button type="button" variant="outline" size="lg" className="text-sm" onClick={close}>
          Cancel
        </Button>
        <SubmitButton size="lg" className="flex-1 text-sm">
          Save plan
        </SubmitButton>
      </SheetFooter>
    </form>
  );
}
