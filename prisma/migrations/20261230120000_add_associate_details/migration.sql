-- Details about an associate, held before they are a contact: the same facts a
-- `Contact` has columns for, so promoting one has somewhere to put them.
--
-- Purely additive: ten nullable columns and one defaulted precision. No
-- existing column is re-expressed and nothing is backfilled. A job or a
-- birthday already written in a note stays in the note, because reading it out
-- of free text would be a guess.
ALTER TABLE `Associate` ADD COLUMN `birthDate` DATE NULL,
    ADD COLUMN `birthDatePrecision` ENUM('DAY', 'MONTH', 'YEAR', 'MONTH_DAY') NOT NULL DEFAULT 'DAY',
    ADD COLUMN `city` VARCHAR(120) NULL,
    ADD COLUMN `country` VARCHAR(120) NULL,
    ADD COLUMN `email` VARCHAR(255) NULL,
    ADD COLUMN `employer` VARCHAR(191) NULL,
    ADD COLUMN `nickname` VARCHAR(120) NULL,
    ADD COLUMN `occupation` VARCHAR(191) NULL,
    ADD COLUMN `phone` VARCHAR(255) NULL,
    ADD COLUMN `pronouns` VARCHAR(48) NULL,
    ADD COLUMN `region` VARCHAR(120) NULL;
