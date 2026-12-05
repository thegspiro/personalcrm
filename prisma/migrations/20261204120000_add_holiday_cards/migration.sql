-- Holiday cards: a standing list of who gets a card, one season per year, a
-- standard message per card type per season, and one card per recipient per
-- season. Purely additive — five new tables, six new columns that are nullable
-- or defaulted, and one enum value appended — so nothing existing is
-- re-expressed, there is nothing to backfill before a drop, and every existing
-- row reads exactly as it did before.
--
-- Written by hand to match what `prisma migrate dev` generates from the schema;
-- `down.sql` beside it reverses it.
--
-- The text columns marked encrypted in `schema.prisma` hold AES-256-GCM
-- ciphertext and are TEXT for that reason, not because the names are long.
-- The return address is one encrypted JSON column rather than six, so its
-- shape is not readable from the database either.
--
-- Every key between card rows, and from a card member to a person, names
-- `(ownerId, id)`, so a card cannot hang off another account's season or
-- person. The mailing address and the card type keep single-column keys: the
-- address is `SET NULL`, which MariaDB refuses on a composite key whose
-- `ownerId` is not nullable (and `Address` has no `ownerId`), and every
-- reference to a `TaxonomyTerm` is single-column. The card service checks
-- their owner instead.
--
-- Card types arrive as ordinary `TaxonomyTerm` rows from `runStartupTasks` at
-- the next boot, like every other default term; nothing here inserts them.

-- AlterTable
ALTER TABLE `Session` ADD COLUMN `reauthenticatedAt` DATETIME(3) NULL;

-- Appends CARD_TYPE to the end of the kind enum. Existing values keep their
-- position and their meaning, so no stored row changes.
-- AlterTable
ALTER TABLE `TaxonomyTerm` MODIFY `kind` ENUM('CONTACT_CATEGORY', 'CONTACT_METHOD_TYPE', 'INTERACTION_TYPE', 'FACT_CATEGORY', 'DATE_TYPE', 'RELATIONSHIP_TYPE', 'DATING_STAGE', 'DATE_ACTIVITY_TYPE', 'MEETING_SOURCE', 'GIFT_OCCASION', 'LIFE_EVENT_TYPE', 'PLAN_CATEGORY', 'HAPPENING_TYPE', 'CARD_TYPE') NOT NULL;

-- AlterTable
ALTER TABLE `UserPreference` ADD COLUMN `cardFromLine` TEXT NULL,
    ADD COLUMN `cardLabelFont` VARCHAR(16) NOT NULL DEFAULT 'script',
    ADD COLUMN `cardLabelHeightIn` DECIMAL(4, 2) NOT NULL DEFAULT 2.00,
    ADD COLUMN `cardLabelWidthIn` DECIMAL(4, 2) NOT NULL DEFAULT 3.00,
    ADD COLUMN `cardReturnAddress` TEXT NULL;

-- CreateTable
CREATE TABLE `CardRecipient` (
    `id` VARCHAR(191) NOT NULL,
    `ownerId` VARCHAR(191) NOT NULL,
    `envelopeName` TEXT NOT NULL,
    `greetingName` TEXT NOT NULL,
    `notes` TEXT NULL,
    `cardTypeId` VARCHAR(191) NULL,
    `addressId` VARCHAR(191) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `CardRecipient_ownerId_isActive_idx`(`ownerId`, `isActive`),
    INDEX `CardRecipient_cardTypeId_idx`(`cardTypeId`),
    INDEX `CardRecipient_addressId_idx`(`addressId`),
    UNIQUE INDEX `CardRecipient_ownerId_id_key`(`ownerId`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CardRecipientMember` (
    `recipientId` VARCHAR(191) NOT NULL,
    `ownerId` VARCHAR(191) NOT NULL,
    `contactId` VARCHAR(191) NOT NULL,
    `sortOrder` INTEGER NOT NULL DEFAULT 0,

    INDEX `CardRecipientMember_ownerId_recipientId_idx`(`ownerId`, `recipientId`),
    INDEX `CardRecipientMember_ownerId_contactId_idx`(`ownerId`, `contactId`),
    PRIMARY KEY (`recipientId`, `contactId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CardSeason` (
    `id` VARCHAR(191) NOT NULL,
    `ownerId` VARCHAR(191) NOT NULL,
    `year` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `CardSeason_ownerId_id_key`(`ownerId`, `id`),
    UNIQUE INDEX `CardSeason_ownerId_year_key`(`ownerId`, `year`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CardSeasonMessage` (
    `id` VARCHAR(191) NOT NULL,
    `ownerId` VARCHAR(191) NOT NULL,
    `seasonId` VARCHAR(191) NOT NULL,
    `cardTypeId` VARCHAR(191) NOT NULL,
    `body` TEXT NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `CardSeasonMessage_ownerId_seasonId_idx`(`ownerId`, `seasonId`),
    INDEX `CardSeasonMessage_cardTypeId_idx`(`cardTypeId`),
    UNIQUE INDEX `CardSeasonMessage_seasonId_cardTypeId_key`(`seasonId`, `cardTypeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Card` (
    `id` VARCHAR(191) NOT NULL,
    `ownerId` VARCHAR(191) NOT NULL,
    `seasonId` VARCHAR(191) NOT NULL,
    `recipientId` VARCHAR(191) NOT NULL,
    `cardTypeId` VARCHAR(191) NULL,
    `cardTypeLabel` VARCHAR(96) NULL,
    `personalNote` TEXT NULL,
    `fromLine` TEXT NULL,
    `labelPrintedAt` DATETIME(3) NULL,
    `sentAt` DATETIME(3) NULL,
    `skipped` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Card_ownerId_seasonId_idx`(`ownerId`, `seasonId`),
    INDEX `Card_ownerId_recipientId_idx`(`ownerId`, `recipientId`),
    INDEX `Card_cardTypeId_idx`(`cardTypeId`),
    UNIQUE INDEX `Card_seasonId_recipientId_key`(`seasonId`, `recipientId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `CardRecipient` ADD CONSTRAINT `CardRecipient_ownerId_fkey` FOREIGN KEY (`ownerId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CardRecipient` ADD CONSTRAINT `CardRecipient_cardTypeId_fkey` FOREIGN KEY (`cardTypeId`) REFERENCES `TaxonomyTerm`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CardRecipient` ADD CONSTRAINT `CardRecipient_addressId_fkey` FOREIGN KEY (`addressId`) REFERENCES `Address`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CardRecipientMember` ADD CONSTRAINT `CardRecipientMember_ownerId_recipientId_fkey` FOREIGN KEY (`ownerId`, `recipientId`) REFERENCES `CardRecipient`(`ownerId`, `id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CardRecipientMember` ADD CONSTRAINT `CardRecipientMember_ownerId_contactId_fkey` FOREIGN KEY (`ownerId`, `contactId`) REFERENCES `Contact`(`ownerId`, `id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CardSeason` ADD CONSTRAINT `CardSeason_ownerId_fkey` FOREIGN KEY (`ownerId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CardSeasonMessage` ADD CONSTRAINT `CardSeasonMessage_ownerId_fkey` FOREIGN KEY (`ownerId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CardSeasonMessage` ADD CONSTRAINT `CardSeasonMessage_ownerId_seasonId_fkey` FOREIGN KEY (`ownerId`, `seasonId`) REFERENCES `CardSeason`(`ownerId`, `id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CardSeasonMessage` ADD CONSTRAINT `CardSeasonMessage_cardTypeId_fkey` FOREIGN KEY (`cardTypeId`) REFERENCES `TaxonomyTerm`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Card` ADD CONSTRAINT `Card_ownerId_fkey` FOREIGN KEY (`ownerId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Card` ADD CONSTRAINT `Card_ownerId_seasonId_fkey` FOREIGN KEY (`ownerId`, `seasonId`) REFERENCES `CardSeason`(`ownerId`, `id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Card` ADD CONSTRAINT `Card_ownerId_recipientId_fkey` FOREIGN KEY (`ownerId`, `recipientId`) REFERENCES `CardRecipient`(`ownerId`, `id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Card` ADD CONSTRAINT `Card_cardTypeId_fkey` FOREIGN KEY (`cardTypeId`) REFERENCES `TaxonomyTerm`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
