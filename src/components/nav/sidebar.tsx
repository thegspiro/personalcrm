"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { HeartHandshake } from "lucide-react";
import { cn } from "@/lib/utils";
import { Icon } from "./icon";
import { PRIMARY_NAV, isActive, visibleNav } from "./nav-items";

/**
 * The desktop menu: a narrow rail with the same five places as the phone's
 * bottom bar, so the width goes to the list and the person instead.
 */
export function Sidebar({ hideDating = false }: { hideDating?: boolean }) {
  const pathname = usePathname();

  return (
    <aside className="fixed inset-y-0 left-0 z-40 hidden w-20 flex-col border-r border-border bg-sidebar lg:flex">
      <div className="flex h-16 items-center justify-center">
        <div className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <HeartHandshake className="size-4" />
          <span className="sr-only">Personal CRM</span>
        </div>
      </div>

      <nav aria-label="Primary" className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <ul className="grid gap-1">
          {visibleNav(PRIMARY_NAV, hideDating).map((item) => {
            const active = isActive(pathname, item);
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-14 flex-col items-center justify-center gap-1 rounded-lg px-1 text-[11px] font-medium transition-colors",
                    active
                      ? "bg-accent-3 text-accent-11"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <Icon name={item.icon} className="size-[18px] shrink-0" />
                  {item.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}
