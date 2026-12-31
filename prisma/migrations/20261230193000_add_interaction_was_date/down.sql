-- Rollback, run by hand. Not applied by `prisma migrate`.
-- Loses which surviving interactions were once dates. The dates themselves,
-- and every interaction, are untouched.
ALTER TABLE `Interaction` DROP COLUMN `wasDate`;
