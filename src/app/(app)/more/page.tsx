import Link from "next/link";
import type { Metadata } from "next";
import { ChevronRight } from "lucide-react";
import { Icon } from "@/components/nav/icon";
import { SECONDARY_NAV } from "@/components/nav/nav-items";

export const metadata: Metadata = { title: "Lists" };

/** Everything that is not one of the five places in the menu. */
export default function MorePage() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <h2 className="text-lg font-semibold tracking-tight">Lists</h2>
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-2 sm:grid-cols-2">
        {SECONDARY_NAV.map((item) => (
          <li key={item.href}>
            <Link
              href={item.href}
              className="flex min-h-14 min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-3 transition-colors hover:bg-muted/60"
            >
              <Icon name={item.icon} className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{item.label}</span>
                {item.hint ? (
                  <span className="block truncate text-xs text-muted-foreground">{item.hint}</span>
                ) : null}
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
