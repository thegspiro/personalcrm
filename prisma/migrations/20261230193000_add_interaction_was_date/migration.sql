-- Whether an interaction was logged as a date, kept on the interaction itself.
--
-- `DateEntry` already says so, but deleting the contact cascades it away and
-- leaves the interaction. Additive: one defaulted column, then a backfill from
-- the entries that still exist. `updatedAt` is left alone. A date whose entry
-- has already been cascaded away cannot be recovered and stays false.
ALTER TABLE `Interaction` ADD COLUMN `wasDate` BOOLEAN NOT NULL DEFAULT false;

UPDATE `Interaction` AS i
    INNER JOIN `DateEntry` AS d ON d.`interactionId` = i.`id`
    SET i.`wasDate` = true;
