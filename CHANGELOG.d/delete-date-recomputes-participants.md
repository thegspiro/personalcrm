### Deleting a date updates everyone who was on it — 2026-12-22

*Schema: none*

#### Fixed

- **Deleting a date from the date log recomputes last contact for every person
  on it.** A date's interaction can have other people added to it from the
  timeline. Deleting the date updated only the person it was a date with, so
  anyone else kept a "last spoke" — and a reminder counted from it — pointing
  at an evening that no longer existed, until something else happened to
  refresh them. They now fall back to the interaction before it straight away.
