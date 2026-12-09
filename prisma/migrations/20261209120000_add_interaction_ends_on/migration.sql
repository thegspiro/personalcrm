-- The last day of an interaction that ran past the day it started: a trip, a
-- weekend away. Purely additive: one nullable DATE column. No existing column
-- is re-expressed and nothing is backfilled — every interaction logged before
-- this is a single moment, which is what NULL means, so nobody's last-contact
-- date or next reminder moves when this is applied.
--
-- Deliberately not derived from `durationMinutes`: a duration nobody entered
-- as an end date is not an end date, and guessing one would move the
-- keep-in-touch clock on the strength of it.
ALTER TABLE `Interaction` ADD COLUMN `endsOn` DATE NULL;
