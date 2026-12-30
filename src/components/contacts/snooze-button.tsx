"use client";

import { BellOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAction } from "@/components/form/use-action";
import { snoozeContact } from "@/server/actions/contacts";

/**
 * Put a reminder off. Only worth drawing for somebody with a cadence: without
 * one there is no reminder to put off.
 */
export function SnoozeButton({ contactId, className }: { contactId: string; className?: string }) {
  const run = useAction();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline" className={className}>
          <BellOff />
          Snooze
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Snooze reminders</DropdownMenuLabel>
        {[7, 30, 90].map((days) => (
          <DropdownMenuItem
            key={days}
            className="min-h-11 lg:min-h-0"
            onSelect={() => void run(() => snoozeContact(contactId, days), `Snoozed ${days} days`)}
          >
            {days} days
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
