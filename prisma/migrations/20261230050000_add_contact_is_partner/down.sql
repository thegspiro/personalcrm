-- Rollback, run by hand. Not applied by `prisma migrate`.
-- Loses which contacts were marked as a partner, and nothing else. Their
-- keep-in-touch cadence is still stored; `nextTouchAt` stays empty until the
-- contact is next saved or logged with.
ALTER TABLE `Contact` DROP COLUMN `isPartner`;
