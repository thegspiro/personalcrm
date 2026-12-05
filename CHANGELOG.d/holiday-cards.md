### Holiday cards — 2026-12-04

*Schema: 20261204120000_add_holiday_cards*

#### Added
- **Holiday cards.** A new **Cards** section keeps a standing list of who gets
  a card, one entry per envelope — one person, a couple, a household. Each year
  you start a season and every active entry gets a card for it, from its usual
  type (Merry Christmas, Happy Holidays and Happy Hanukkah are added to every
  account; the list is editable under Settings → Types). Each card has a
  standard message for its type, a personal note, a from line, and printed,
  sent and skipped marks. Last year's note is shown beside this year's, recent
  life events of the people on a card are shown as prompts, and counts by type,
  addressed, printed, sent and missing address sit at the top. Past years can
  be started too. People are added from their profile ("Add to card list"), from
  the Cards page, or a whole household at once.
- **Mailing labels.** A label page prints one label per page at the size you
  set (3 by 2 inches by default) in a font you choose: three bundled
  open-licensed families (Dancing Script, EB Garamond, Playfair Display) or
  plain system type. The fonts are served by the app; nothing is fetched from a
  font service. Labels ask for your password again, remembered for ten minutes
  on that sign-in only.
- **`DATA_ENCRYPTION_KEY`, a new setting, and the encrypted card text it
  protects.** Recipient names and notes, each year's messages, a card's note
  and from line, and your own from line and return address are encrypted in the
  database. Ids, years, card types, dates and the printed or sent marks are not.
  **Mailing addresses are not encrypted yet**: a card uses the address already
  on the person's profile, which is plain text like every other address, and
  encrypting addresses is a planned follow-up.
- **Where the key comes from.** Leave it empty and the container generates one
  into `/config/secrets.json` the first time it boots on this version. An
  existing install gains it then; the session secret and database password in
  that file are untouched. Set your own with 32 or more characters (a shorter
  value stops the container at startup). `.env.example` ships it empty.

#### Changed
- **Back the key up, apart from your database backups.** It stops someone who
  copies a database file or dump without the key. It does not stop anyone who
  controls the server or is signed in as you. Losing the key loses the
  encrypted card text for good, and changing it once cards exist is not
  supported: text written under the old key reads "Can't be read with the
  current key" and is never overwritten unless you type it in again. The
  automatic dumps do not contain `secrets.json`, so they restore every card
  except the readable text unless the key is kept somewhere else too.
- **The privacy lock hides a card whole.** A card with any private person on it
  is absent, with its history, from the list, every count, the life-event
  prompts and the label page while the lock is closed. A person can be on more
  than one card, and the app never says someone is already on your list.
- **Everything under Cards is sent as `Cache-Control: private, no-store` and is
  never kept for offline reading.**
- **Export includes cards, decrypted, under `cards`.** The export file itself is
  not encrypted, so keep it as you keep the rest of the export. Import does not
  read card data. Export is still refused while the lock is closed.
- **Merging two people moves their card memberships to the survivor. Deleting
  the only person on a card deletes that card and its history.** A card that
  still has someone on it stays, and archiving a person keeps their cards.
- **An install reachable from the internet should set `DISABLE_SIGNUP=true`
  once its accounts exist.** It ships `false`.

#### Fixed
- **A happening type that was in use could be deleted** from Settings → Types,
  leaving the happenings that carried it without a type. It is now refused like
  every other type in use, and you are told to turn it off instead.
- **The Settings usage count for happening types always showed 0**, so a type
  in use looked unused. It now counts the happenings that use it, honouring the
  privacy lock like the other counts.
