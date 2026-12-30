-- Rollback for 20261230120000_add_associate_details.
--
-- Not run by Prisma; run it by hand with
-- `npx prisma db execute --schema prisma/schema.prisma --file <this file>`, and only
-- against a database that has already applied the migration. Then delete the
-- migration's row from `_prisma_migrations` and deploy the previous release.
--
-- Loses every detail entered on an associate, since the previous release has
-- nowhere to keep them. Export the account first (Settings, JSON) if any
-- matter. Names, links and notes stay, and so does anyone already promoted,
-- with the details that were copied to their profile.
ALTER TABLE `Associate` DROP COLUMN `birthDate`,
    DROP COLUMN `birthDatePrecision`,
    DROP COLUMN `city`,
    DROP COLUMN `country`,
    DROP COLUMN `email`,
    DROP COLUMN `employer`,
    DROP COLUMN `nickname`,
    DROP COLUMN `occupation`,
    DROP COLUMN `phone`,
    DROP COLUMN `pronouns`,
    DROP COLUMN `region`;
