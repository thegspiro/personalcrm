### Trips and other interactions that run for days — 2026-12-09

*Schema: `20261209120000_add_interaction_ends_on` — one nullable `DATE` column,
`Interaction.endsOn`. Additive; nothing is backfilled and no existing row
changes.*

#### Added

- **An interaction can have an end date.** Logging or editing anything — a
  trip, a weekend away, a visit — now offers an optional "Ends" day, on the log
  form, the edit form, rapid backfill, the dating date log and quick add. It is
  a day rather than a time, read in your account's timezone.
- **Your next reminder counts from the day it ended.** A week away with someone
  is contact on every day of it, so the keep-in-touch clock now starts when you
  parted rather than when you set off. This applies as soon as the trip has
  started: you are never shown as overdue with someone you are currently away
  with. A trip logged ahead of time does not count until its first day arrives,
  exactly as a future-dated interaction never has.
- **Quick add reads a range.** "trip with Sam 3-10 Dec" or "hiking with Priya
  from Friday to Sunday" proposes a start and an end for you to confirm.
- **The range is shown where the interaction is.** The timeline and the date
  log say "until Dec 10", and the calendar puts the interaction on every day it
  covers.

#### Changed

- **"Last spoke" wording while a trip is under way.** A person's page reads
  "Together until Dec 10", and the dating pipeline "together until Dec 10",
  instead of counting days from a date that has not come yet. While the
  privacy lock is closed the page reads "Spoke today" instead: the end day may
  belong to a private trip, so it is left out of the response altogether.
- **The hourly scheduler refreshes last-contact dates before it delivers.**
  This is what notices that a trip logged in advance has now started. It only
  looks at interactions that have an end date.

#### What does not change

- Every interaction you have already logged is a single moment and stays one:
  no last-contact date and no reminder moves on upgrade. To give a past trip an
  end, edit it.
- The calendar subscription (`.ics`) still leaves interactions out, with or
  without an end date.
- An end date more than 366 days after the start, or before it, is refused
  rather than saved.
