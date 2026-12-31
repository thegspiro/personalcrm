### Nothing missing without saying so — 2026-12-30

*Schema: none*

#### Fixed
- **Home shows tasks and ideas that are not about anyone while the privacy lock
  is closed.** They disappeared, and so did their counts.
- **New people get your default reminder when it is every six months.** The form
  showed "No cadence" instead, and saved that.
- **A task that was due yesterday or long ago is marked overdue.** Only some past
  dates were.
- **A save that cannot go through says so and keeps what you typed.** A dropped
  connection, or text longer than fits, replaced the page with an error. A save
  that was refused also emptied the form, and no longer does. Boxes now also stop at the
  length they can hold.
- **The log form opened from search closes at once.** It waited for the server,
  so on a slow connection the close button seemed to do nothing.
- **Two unusual addresses no longer show an error page**: a page number far too
  large on the people list, and a repeated search on Places.

#### Security
- **Requests are checked more strictly.** Quick edits to a person accept only the
  fields they are for, a type must belong to your account, and a moment cannot be
  added to a private person while the lock is closed.
