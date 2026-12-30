"use client";

import * as React from "react";
import Link from "next/link";
import { CalendarPlus, Plus } from "lucide-react";
import { Icon } from "@/components/nav/icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { DateField } from "@/components/form/date-field";
import { SubmitButton } from "@/components/form/submit-button";
import { useAction, useAddAction } from "@/components/form/use-action";
import { formatPartialDate } from "@/lib/date-precision";
import { daysAwayLabel, yearsLabel } from "@/lib/partner";
import { formatPlanTime } from "@/lib/plan-time";
import {
  acknowledgeHappening,
  createIdea,
  createImportantDate,
  createPlan,
  schedulePlan,
  setIdeaStatus,
} from "@/server/actions/details";
import type { PartnerOverview } from "@/server/queries/partner";

/** Thumb-sized on a phone, compact beside a mouse. */
const TAP = "h-11 lg:h-8";

/**
 * You and your partner, in one card: what to remember, what you have arranged,
 * what you could do, and what to ask about.
 *
 * It takes the place of the reminder to get in touch, which a partner never
 * gets. Every row is one the app already keeps and every button calls the
 * action its full section uses, so nothing here is a second copy.
 *
 * `onHome` adds what the person's own page already has around it: a link to
 * them, and the saved things to bring up.
 */
export function PartnerCard({
  partner,
  onHome = false,
}: {
  partner: PartnerOverview;
  onHome?: boolean;
}) {
  const run = useAction();
  const add = useAddAction();
  const [open, setOpen] = React.useState<string | null>(null);
  const close = () => setOpen(null);
  const toggle = (panel: string) => setOpen((current) => (current === panel ? null : panel));

  const name = partner.nickname || partner.firstName;
  const id = `partner-${partner.id}`;
  const nothingToAsk =
    partner.ask.length === 0 && partner.ahead.length === 0 && (!onHome || partner.ideas.length === 0);

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-testid="partner-card"
      className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 rounded-xl border border-border bg-card px-4 py-4"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="HeartHandshake" className="size-4 shrink-0 text-accent-11" />
        <h3 id={`${id}-title`} className="min-w-0 flex-1 truncate text-sm font-semibold">
          You and {name}
        </h3>
        {onHome ? (
          <Link
            href={`/people/${partner.id}`}
            className="-my-3 shrink-0 py-3 text-xs font-medium text-accent-11 hover:underline"
          >
            Open {name}
          </Link>
        ) : null}
      </div>

      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-4 sm:grid-cols-2">
        <Group title="Your next plans">
          {partner.plans.length === 0 ? (
            <Quiet>Nothing arranged yet.</Quiet>
          ) : (
            <ul className="grid gap-2">
              {partner.plans.map((plan) => (
                <Row
                  key={plan.id}
                  title={plan.title}
                  detail={[
                    formatPartialDate(plan.plannedFor, "DAY", { short: true }),
                    formatPlanTime(plan.plannedStartMinute),
                    plan.location,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  aside={daysAwayLabel(plan.daysAway)}
                />
              ))}
            </ul>
          )}
          <PanelButton open={open === "plan"} onClick={() => toggle("plan")}>
            <CalendarPlus />
            Plan something
          </PanelButton>
          {open === "plan" ? (
            <Panel>
              <form action={add(createPlan, close, "Planned")} className="grid gap-2.5">
                <input type="hidden" name="contactId" value={partner.id} />
                <input type="hidden" name="status" value="PLANNED" />
                <Field label="What are you doing?" htmlFor={`${id}-plan-title`}>
                  <Input
                    id={`${id}-plan-title`}
                    name="title"
                    required
                    maxLength={191}
                    placeholder="Dinner at the new place"
                  />
                </Field>
                <WhenFields idPrefix={`${id}-plan`} />
                <SubmitButton size="sm" className={TAP}>
                  Save plan
                </SubmitButton>
              </form>
            </Panel>
          ) : null}
        </Group>

        <Group title="Dates to remember">
          {partner.dates.length === 0 ? (
            <Quiet>No birthday or anniversary saved yet.</Quiet>
          ) : (
            <ul className="grid gap-2">
              {partner.dates.map((date) => (
                <Row
                  key={date.id}
                  icon={date.icon}
                  title={date.label}
                  detail={[
                    formatPartialDate(date.displayDate, date.precision, { short: true }),
                    yearsLabel(date.turning, date.isBirthday),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  aside={daysAwayLabel(date.daysAway)}
                />
              ))}
            </ul>
          )}
          {partner.hasAnniversary ? null : partner.anniversaryTypeId === null ? (
            // Saved without its type, the date could not be told apart from any
            // other, and this would go on asking for one that is already there.
            <Quiet>
              To add your anniversary here, first turn the Anniversary date type back on, or restore
              it, in{" "}
              <Link href="/settings" className="underline underline-offset-2">
                Settings
              </Link>
              .
            </Quiet>
          ) : (
            <>
              <PanelButton open={open === "anniversary"} onClick={() => toggle("anniversary")}>
                <Plus />
                Add your anniversary
              </PanelButton>
              {open === "anniversary" ? (
                <Panel>
                  <form
                    action={add(createImportantDate, close, "Anniversary added")}
                    className="grid gap-2.5"
                  >
                    <input type="hidden" name="contactId" value={partner.id} />
                    <input type="hidden" name="typeId" value={partner.anniversaryTypeId} />
                    <input type="hidden" name="recurrence" value="ANNUAL" />
                    <input type="hidden" name="reminderMode" value="default" />
                    <Field label="What is it?" htmlFor={`${id}-anniversary-label`}>
                      <Input
                        id={`${id}-anniversary-label`}
                        name="label"
                        required
                        maxLength={191}
                        defaultValue="Anniversary"
                      />
                    </Field>
                    <DateField
                      name="date"
                      idPrefix={`${id}-anniversary`}
                      label="When did it start?"
                      required
                      presets={[]}
                      hint="You'll be reminded a week before and on the day, as long as you give a day and month."
                    />
                    <SubmitButton size="sm" className={TAP}>
                      Save anniversary
                    </SubmitButton>
                  </form>
                </Panel>
              ) : null}
            </>
          )}
        </Group>

        <Group title="Ideas for going out">
          {partner.outings.length === 0 ? (
            <Quiet>Save places and things {name} would like, and pick one when a day is free.</Quiet>
          ) : (
            <ul className="grid gap-2">
              {partner.outings.map((outing) => (
                <li key={outing.id} className="grid min-w-0 gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm">{outing.title}</p>
                      {outing.location ? (
                        <p className="truncate text-xs text-muted-foreground">{outing.location}</p>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={TAP}
                      aria-expanded={open === outing.id}
                      aria-label={`Pick a day for ${outing.title}`}
                      onClick={() => toggle(outing.id)}
                    >
                      Pick a day
                    </Button>
                  </div>
                  {open === outing.id ? (
                    <Panel>
                      <form action={add(schedulePlan, close, "Planned")} className="grid gap-2.5">
                        <input type="hidden" name="id" value={outing.id} />
                        {/* Saved for anyone: the evening becomes a copy with this
                            person, and the idea stays on the list. */}
                        {outing.shared ? (
                          <>
                            <input type="hidden" name="contactId" value={partner.id} />
                            <input type="hidden" name="keepInList" value="true" />
                          </>
                        ) : null}
                        <WhenFields idPrefix={`${id}-${outing.id}`} />
                        <SubmitButton size="sm" className={TAP}>
                          Save plan
                        </SubmitButton>
                      </form>
                    </Panel>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <QuickAdd
            id={`${id}-outing`}
            name="title"
            label={`An idea for going out with ${name}`}
            placeholder="Add an idea"
            maxLength={191}
            contactId={partner.id}
            action={createPlan}
          />
          <More shown={partner.outings.length} total={partner.outingTotal} href="/ideas" />
        </Group>

        <Group title={`Ask ${name} about`}>
          {nothingToAsk ? (
            <Quiet>
              Note what {name} has coming up, like an interview or a trip, and it will show here
              when it&apos;s time to ask.
            </Quiet>
          ) : (
            <ul className="grid gap-2">
              {partner.ask.map((item) => (
                <Row
                  key={item.id}
                  title={`How did it go: ${item.title}`}
                  detail={item.when}
                  done={{
                    label: `Done asking about ${item.title}`,
                    onClick: () => void run(() => acknowledgeHappening(item.id), "Asked"),
                  }}
                />
              ))}
              {partner.ahead.map((item) => (
                <Row
                  key={item.id}
                  title={item.title}
                  detail={item.when}
                  aside={item.now ? "now" : "coming up"}
                />
              ))}
              {onHome
                ? partner.ideas.map((idea) => (
                    <Row
                      key={idea.id}
                      title={idea.content}
                      done={{
                        label: `Done bringing up ${idea.content}`,
                        onClick: () => void run(() => setIdeaStatus(idea.id, "USED"), "Brought up"),
                      }}
                    />
                  ))
                : null}
            </ul>
          )}
          {onHome ? (
            <>
              <QuickAdd
                id={`${id}-idea`}
                name="content"
                label={`Something to bring up with ${name}`}
                placeholder="Add something to bring up"
                contactId={partner.id}
                action={createIdea}
              />
              <More
                shown={partner.ideas.length}
                total={partner.ideaTotal}
                href={`/people/${partner.id}`}
              />
            </>
          ) : null}
          <a
            href={onHome ? `/people/${partner.id}#happenings` : "#happenings"}
            className="inline-flex min-h-11 items-center text-xs font-medium text-accent-11 hover:underline lg:min-h-0"
          >
            Add something they have coming up
          </a>
        </Group>
      </div>
    </section>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-2">
      <h4 className="text-xs font-medium text-muted-foreground">{title}</h4>
      {children}
    </div>
  );
}

function Quiet({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

function Row({
  title,
  detail,
  aside,
  icon,
  done,
}: {
  title: string;
  detail?: string;
  aside?: string;
  icon?: string | null;
  done?: { label: string; onClick: () => void };
}) {
  return (
    <li className="flex min-w-0 items-center gap-2">
      {icon ? <Icon name={icon} className="size-4 shrink-0 text-muted-foreground" /> : null}
      <div className="min-w-0 flex-1">
        <p className="break-words text-sm">{title}</p>
        {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
      </div>
      {aside ? (
        <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">{aside}</span>
      ) : null}
      {done ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={TAP}
          aria-label={done.label}
          onClick={done.onClick}
        >
          Done
        </Button>
      ) : null}
    </li>
  );
}

function PanelButton({
  open,
  onClick,
  children,
}: {
  open: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className={`${TAP} justify-self-start`}
      aria-expanded={open}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function Panel({ children }: { children: React.ReactNode }) {
  return <div className="min-w-0 rounded-lg border border-dashed border-border p-3">{children}</div>;
}

/**
 * The day, the time and a reminder.
 *
 * The reminder starts on "1 day before" where every other plan form starts on
 * none. Being reminded of dates together is what marking a partner asks for,
 * and the choice is on screen to change before anything is saved.
 */
function WhenFields({ idPrefix }: { idPrefix: string }) {
  return (
    <>
      <DateField
        name="plannedFor"
        idPrefix={`${idPrefix}-day`}
        label="Which day?"
        allowPrecision={false}
        presets={["today"]}
        required
      />
      <Field label="Start time" htmlFor={`${idPrefix}-time`}>
        <Input id={`${idPrefix}-time`} name="plannedStartTime" type="time" />
      </Field>
      <Field label="Remind me" htmlFor={`${idPrefix}-reminder`}>
        <select
          id={`${idPrefix}-reminder`}
          name="reminderMode"
          defaultValue="day-before"
          className="h-11 w-full rounded-lg border border-input bg-card px-3 text-sm lg:h-10"
        >
          <option value="day-before">1 day before</option>
          <option value="on-day">On the day</option>
          <option value="week">1 week before</option>
          <option value="disabled">No reminders</option>
        </select>
      </Field>
    </>
  );
}

function QuickAdd({
  id,
  name,
  label,
  placeholder,
  maxLength,
  contactId,
  action,
}: {
  id: string;
  name: string;
  label: string;
  placeholder: string;
  maxLength?: number;
  contactId: string;
  action: typeof createIdea;
}) {
  const add = useAddAction();
  return (
    // Nothing to close: React clears an uncontrolled form once its action ends.
    <form
      action={add(action, () => {}, "Saved")}
      className="flex min-w-0 items-center gap-2"
    >
      <input type="hidden" name="contactId" value={contactId} />
      <Input
        id={id}
        name={name}
        aria-label={label}
        placeholder={placeholder}
        maxLength={maxLength}
        required
        className="h-11 min-w-0 flex-1 lg:h-8"
      />
      <SubmitButton size="sm" variant="outline" className={TAP}>
        Add
      </SubmitButton>
    </form>
  );
}

function More({ shown, total, href }: { shown: number; total: number; href: string }) {
  if (total <= shown) return null;
  return (
    <Link
      href={href}
      className="inline-flex min-h-11 items-center text-xs font-medium text-accent-11 hover:underline lg:min-h-0"
    >
      See all {total}
    </Link>
  );
}
