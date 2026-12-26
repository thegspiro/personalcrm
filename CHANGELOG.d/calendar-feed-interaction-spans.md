### Trips appear in the calendar subscription — 2026-12-26

*Schema: none*

#### Changed

- **An interaction with an end date now appears in the subscribed calendar.**
  Anything logged as running past the day it started — a trip, a visit — is
  carried as one all-day event across its days, named with the person it was
  with. It appears on its next refresh by your calendar app; nothing needs
  re-subscribing. A single conversation is still left out, as before.
- **The feed's privacy rules are unchanged, and one is now explicit.** It is
  still read with the lock shut, so an interaction marked private, or with a
  private contact on it, never appears. A date log entry never appears either,
  even one with an end date: the dating layer stays behind the lock.
