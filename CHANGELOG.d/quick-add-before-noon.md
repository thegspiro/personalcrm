### Quick add counts before noon — 2026-12-30

*Schema: none*

#### Fixed

- **"Coffee with Sarah" typed in the morning counts right away.** Quick add stores a day without a time as noon, so before noon it was a conversation in the future: Sarah stayed on the overdue list, and a new person read "Nothing logged yet", until lunchtime. It is now stored as the moment you typed it when that day is today and noon has not come.
