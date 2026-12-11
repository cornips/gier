ALTER TABLE `price_points` ADD `vat_added` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Stores whose prices already had VAT added on reading (the registry's wholesale shops).
UPDATE `price_points` SET `vat_added` = 1 WHERE `source` = 'read' AND `listing_id` IN (SELECT `listings`.`id` FROM `listings` JOIN `stores` ON `stores`.`id` = `listings`.`store_id` WHERE json_extract(`stores`.`rules`, '$.pricesExcludeVat') = 1);
