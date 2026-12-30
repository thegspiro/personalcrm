import Link from "next/link";
import { Phone } from "lucide-react";
import { displayName, initialsOf } from "@/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { QuickLog } from "@/components/contacts/quick-log";
import { SnoozeButton } from "@/components/contacts/snooze-button";
import type { TermOption } from "@/components/form/term-select";

/** Enough to start a conversation; the rest is on their page. */
const IDEAS_SHOWN = 3;

/**
 * Whoever is most overdue, ready to deal with: what to bring up, a way to call,
 * and somewhere to say it happened. Logging or snoozing brings on the next.
 */
export function NextPersonCard({
  person,
  due,
  lastSeen,
  callHref,
  ideas,
  interactionTypes,
}: {
  person: {
    id: string;
    firstName: string;
    lastName: string | null;
    nickname: string | null;
    avatarPath: string | null;
  };
  /** "3d overdue", or "today". */
  due: string;
  lastSeen: string;
  callHref: string | null;
  ideas: Array<{ id: string; content: string }>;
  interactionTypes: TermOption[];
}) {
  const href = `/people/${person.id}`;
  return (
    <section aria-label="Next up" className="grid min-w-0 gap-3 rounded-xl border border-border bg-card p-4">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar className="size-12 shrink-0">
          {person.avatarPath ? <AvatarImage src={person.avatarPath} alt="" /> : null}
          <AvatarFallback>{initialsOf(person.firstName, person.lastName)}</AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-base font-semibold">
            <Link href={href} className="underline-offset-4 hover:underline">
              {displayName(person)}
            </Link>
          </h3>
          <p className="text-xs text-muted-foreground">
            <span className="font-medium text-[var(--warning-11)]">{due}</span> · {lastSeen}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {callHref ? (
          <Button asChild size="sm" variant="outline" className="h-11 px-3.5 lg:h-8 lg:px-3">
            <a href={callHref}>
              <Phone />
              Call
            </a>
          </Button>
        ) : null}
        <SnoozeButton contactId={person.id} className="h-11 px-3.5 lg:h-8 lg:px-3" />
        <Button asChild size="sm" variant="outline" className="h-11 px-3.5 lg:h-8 lg:px-3">
          <Link href={href}>Open their page</Link>
        </Button>
      </div>

      {ideas.length > 0 ? (
        <div className="grid min-w-0 gap-1">
          <p className="text-xs font-medium text-muted-foreground">Bring this up</p>
          <ul className="grid gap-1 text-sm">
            {ideas.slice(0, IDEAS_SHOWN).map((idea) => (
              <li key={idea.id} className="min-w-0 break-words">
                {idea.content}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Keyed by person: the box must not carry one person's words to the next. */}
      <QuickLog
        key={person.id}
        contactId={person.id}
        firstName={person.firstName}
        types={interactionTypes}
        replacedWhenLogged
      />
    </section>
  );
}
