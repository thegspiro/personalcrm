-- Rollback for 20261204120000_add_holiday_cards.
--
-- Not run by Prisma; run it by hand with
-- `npx prisma db execute --schema prisma/schema.prisma --file <this file>`, and only
-- against a database that has already applied the migration. Then delete the
-- migration's row from `_prisma_migrations` and deploy the previous release.
--
-- Loses every holiday card record: the card list, its members, every season,
-- standard message and card, the from line, the return address, the label size
-- and font, and the card types themselves (including any you added or
-- renamed). Nothing outside the card feature is touched — the people,
-- addresses and other terms the cards pointed at stay exactly as they are.
-- Sessions lose only when the password was last re-entered for printing.
--
-- Take a dump before rolling back if any of that matters — see docs/backup.md.
-- The card text in a dump is encrypted, so keep `DATA_ENCRYPTION_KEY` with it.
--
-- Re-applying the migration later brings the three starting card types back at
-- the next boot, as it does for any account; the rest is gone.

-- Children first: each of these holds a key into the one after it.
DROP TABLE `Card`;
DROP TABLE `CardSeasonMessage`;
DROP TABLE `CardRecipientMember`;
DROP TABLE `CardSeason`;
DROP TABLE `CardRecipient`;

ALTER TABLE `UserPreference` DROP COLUMN `cardFromLine`,
    DROP COLUMN `cardLabelFont`,
    DROP COLUMN `cardLabelHeightIn`,
    DROP COLUMN `cardLabelWidthIn`,
    DROP COLUMN `cardReturnAddress`;

ALTER TABLE `Session` DROP COLUMN `reauthenticatedAt`;

-- The rows go before the value does: narrowing the enum under a row that still
-- holds CARD_TYPE fails in strict mode, and outside it silently rewrites the
-- row's kind to an empty string — a term of no kind at all.
DELETE FROM `TaxonomyTerm` WHERE `kind` = 'CARD_TYPE';

ALTER TABLE `TaxonomyTerm` MODIFY `kind` ENUM('CONTACT_CATEGORY', 'CONTACT_METHOD_TYPE', 'INTERACTION_TYPE', 'FACT_CATEGORY', 'DATE_TYPE', 'RELATIONSHIP_TYPE', 'DATING_STAGE', 'DATE_ACTIVITY_TYPE', 'MEETING_SOURCE', 'GIFT_OCCASION', 'LIFE_EVENT_TYPE', 'PLAN_CATEGORY', 'HAPPENING_TYPE') NOT NULL;
