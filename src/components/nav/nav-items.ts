export interface NavItem {
  href: string;
  label: string;
  icon: string;
  /** Also highlight this item for these path prefixes. */
  match?: string[];
  /** What is behind it, for the Lists page, which has room to say. */
  hint?: string;
}

/** The whole menu: the bottom tab bar on a phone, the side rail on a desktop. */
export const PRIMARY_NAV: NavItem[] = [
  { href: "/", label: "Today", icon: "House" },
  { href: "/people", label: "People", icon: "Users", match: ["/people"] },
  { href: "/calendar", label: "Calendar", icon: "CalendarDays", match: ["/calendar"] },
  { href: "/dating", label: "Dating", icon: "Heart", match: ["/dating"] },
  {
    // The address predates the label and is kept: bookmarks and saved home
    // screen links still open it.
    href: "/more",
    label: "Lists",
    icon: "LayoutList",
    match: [
      "/more",
      "/tasks",
      "/timeline",
      "/gifts",
      "/cards",
      "/ideas",
      "/locations",
      "/family",
      "/settings",
    ],
  },
];

/** Everything else, one tap in: the Lists page and the command palette. */
export const SECONDARY_NAV: NavItem[] = [
  {
    href: "/tasks",
    label: "Follow-ups",
    icon: "ListChecks",
    hint: "Who to contact, and your to-dos",
  },
  {
    href: "/timeline",
    label: "Timeline",
    icon: "History",
    match: ["/timeline"],
    hint: "Everything you've logged",
  },
  { href: "/gifts", label: "Gifts", icon: "Gift", hint: "Ideas, and what you've given" },
  {
    href: "/cards",
    label: "Cards",
    icon: "Mail",
    match: ["/cards"],
    hint: "Your holiday card list and labels",
  },
  { href: "/ideas", label: "Ideas", icon: "Lightbulb", hint: "Things to do and to bring up" },
  {
    href: "/locations",
    label: "Places",
    icon: "MapPin",
    match: ["/locations"],
    hint: "Where you've been together",
  },
  {
    href: "/family",
    label: "Family",
    icon: "Home",
    match: ["/family"],
    hint: "Relatives and households",
  },
  {
    href: "/settings",
    label: "Settings",
    icon: "Settings",
    hint: "Reminders, privacy and appearance",
  },
];

export function isActive(pathname: string, item: NavItem): boolean {
  if (item.href === "/") return pathname === "/";
  const prefixes = item.match ?? [item.href];
  return prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Drop Dating from a nav list when the module is hidden.
 *
 * The route itself also redirects — a nav item is a convenience, not a
 * boundary — but leaving the link visible would defeat the point of hiding it.
 */
export function visibleNav(items: NavItem[], hideDating: boolean): NavItem[] {
  if (!hideDating) return items;
  return items.filter((item) => item.href !== "/dating");
}
