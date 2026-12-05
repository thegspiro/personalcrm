import type * as React from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/nav/icon";
import { EmptyState } from "@/components/ui/empty-state";

/**
 * The heading and section links every holiday card page shares, and the one
 * message each of them shows instead of its content when the installation has
 * no encryption key.
 */

export type CardsSection = "year" | "recipients" | "messages" | "settings";

const SECTIONS: ReadonlyArray<{ key: CardsSection; label: string; href: string }> = [
  { key: "year", label: "This year", href: "/cards" },
  { key: "recipients", label: "Card list", href: "/cards/recipients" },
  { key: "messages", label: "Messages", href: "/cards/messages" },
  { key: "settings", label: "Settings", href: "/cards/settings" },
];

export function CardsHeader({
  title,
  subtitle,
  current,
  aside,
}: {
  title: string;
  subtitle?: string;
  current: CardsSection;
  aside?: React.ReactNode;
}) {
  return (
    <div className="grid min-w-0 gap-3 print:hidden">
      <div className="flex min-w-0 items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          {subtitle ? <p className="text-xs text-muted-foreground">{subtitle}</p> : null}
        </div>
        {aside ? <div className="shrink-0">{aside}</div> : null}
      </div>
      <nav aria-label="Holiday cards" className="-mx-1 overflow-x-auto px-1">
        <ul className="flex gap-1.5">
          {SECTIONS.map((section) => (
            <li key={section.key}>
              <Link
                href={section.href}
                aria-current={section.key === current ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-9 items-center whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                  section.key === current
                    ? "border-transparent bg-primary text-primary-foreground"
                    : "border-border bg-card hover:bg-muted",
                )}
              >
                {section.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

export const KEY_MISSING_MESSAGE =
  "Card data is encrypted, and this installation has no encryption key configured. Set DATA_ENCRYPTION_KEY and restart.";

/** Shown in place of every card page's content while no key is configured. */
export function CardsUnavailable() {
  return (
    <EmptyState
      icon={<Icon name="KeyRound" />}
      title="Holiday cards are unavailable"
      description={KEY_MISSING_MESSAGE}
    />
  );
}

/** The text shown in place of a stored value that cannot be decrypted. */
export const UNREADABLE = "Can't be read with the current key";
