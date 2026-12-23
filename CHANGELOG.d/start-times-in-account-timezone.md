### Start times are read in your account's timezone — 2026-12-18

*Schema: none*

#### Fixed

- **"When" on an interaction is your account's clock, not the server's.** The
  time you pick when logging or editing an interaction, a rapid-backfill entry
  or a date was read in the container's `TZ`. Where that differs from your
  account's timezone — an image left at its `Etc/UTC` default is the common
  case — 7:30 in the evening was stored hours away from 7:30 in the evening,
  and close to midnight on a different day, which is the day an end date and
  your next reminder are counted from. It is now read in the timezone set
  under Settings.
- **The picker shows the same clock it is read in.** It used to open on the
  browser's time. Opened from a device in another timezone, an edit form
  showed a moved time and saving it untouched moved the record. It now shows
  your account's time wherever you open it.

- **Saving an edit without touching the time leaves the time alone.** The
  stored moment is kept exactly, including in the hour the clocks go back,
  where "1:30" names two moments and a fresh reading would pick the first.
- **Typing "yesterday" in the picker means your account's yesterday**, the same
  day the "−1 day" button steps to.
- **A first date late in the evening lands on the right day of the dating
  profile.** "First date" was taken from the UTC day, so 11:30pm in New York
  was recorded as the following day.

#### What does not change

- Nothing already stored is rewritten. An interaction saved while the server's
  timezone differed from yours keeps the instant it was given; open it and set
  the time if it matters.
- If the container's `TZ` already matched your account's timezone and your
  browser's, nothing changes for you.
- A value sent with its own offset (`…Z`, `…+02:00`) is still taken as exactly
  that instant.
