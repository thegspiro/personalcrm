### More about friends of friends — 2026-12-30

*Schema: `20261230120000_add_associate_details` (additive, ships a `down.sql`)*

#### Added

- **Details for the people in your people's lives.** Each of them can now hold a
  nickname, pronouns, birthday (as partial as you know it), job, company, where
  they live, a phone number and an email, all optional and all on their own
  page. People → Their people shows the job and place under each name.
- **Tracking one as a person fills in their profile.** The details land in the
  profile's own fields, and the phone and email become contact methods, beside
  the notes that were already copied across.

#### Changed

- **Adding another note is a visible button**, on a friend's page and on the
  person's own, instead of a small grey link or a bare "+". Both are full
  thumb-size on a phone.
- **Merging two entries for the same person** fills in whichever details one was
  missing. Where they disagree, the entry you keep wins and the other value is
  kept as a note.
