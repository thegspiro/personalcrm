### A snooze ends on the day it says — 2026-12-30

*Schema: none*

#### Fixed

- **Snoozing someone brings them back when the snooze ends.** The app restarted
  the whole keep-in-touch cadence at that point, so choosing "7 days" for
  someone on a quarterly cadence hid them for 97. They now return on the day
  you picked, or on their usual date if that is later.
- **People already snoozed are corrected on upgrade.** The first start moves
  their next reminder to where it should have been. Anyone whose snooze has
  already run out becomes due straight away, so you may get several reminders
  at once. Reminders already due, or due within two days, are left alone so
  none is sent twice.
