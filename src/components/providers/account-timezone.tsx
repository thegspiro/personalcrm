"use client";

import * as React from "react";

/**
 * The account's timezone, for the client components that turn an instant into
 * a wall clock and back.
 *
 * A context for the reason `WeekStartProvider` is one: the date-time picker
 * sits at the bottom of several chains — a page, a sheet, the floating log
 * button — and a prop threaded through each is a prop one of them forgets.
 *
 * The server reads a submitted start time in this zone, so the picker has to
 * show times in it too. The browser's own zone is usually the same and is not
 * the one that counts: someone travelling, or a container whose clock is not
 * theirs, is where the two part.
 *
 * Null outside the provider, where a picker falls back to the browser's zone.
 */
const AccountTimezoneContext = React.createContext<string | null>(null);

export function AccountTimezoneProvider({
  value,
  children,
}: {
  value: string;
  children: React.ReactNode;
}) {
  return (
    <AccountTimezoneContext.Provider value={value}>
      {children}
    </AccountTimezoneContext.Provider>
  );
}

export function useAccountTimezone(): string | null {
  return React.useContext(AccountTimezoneContext);
}
