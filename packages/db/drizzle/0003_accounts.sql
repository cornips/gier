-- ADR-017: accounts. Everything that existed belongs to the single user (subject "default").
-- Products, listings and prices stay shared; what someone wants from a product moves to watches.
CREATE TABLE `users` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`subject` text NOT NULL,
	`email` text,
	`language` text,
	`digest_sent_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_subject_unique` ON `users` (`subject`);
--> statement-breakpoint
CREATE TABLE `store_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`store_id` integer NOT NULL,
	`session_encrypted` text NOT NULL,
	`fail_streak` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `store_sessions_user_store_idx` ON `store_sessions` (`user_id`,`store_id`);
--> statement-breakpoint
CREATE TABLE `watches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`target_price_cents` integer,
	`notes` text,
	`archived_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `watches_user_product_idx` ON `watches` (`user_id`,`product_id`);
--> statement-breakpoint
CREATE INDEX `watches_product_idx` ON `watches` (`product_id`);
--> statement-breakpoint
INSERT INTO `users` (`id`, `subject`, `language`, `digest_sent_at`) VALUES (1, 'default',
	(SELECT json_extract(`value`, '$') FROM `settings` WHERE `key` = 'ui.language' AND json_extract(`value`, '$') IN ('en', 'nl')),
	(SELECT CAST(json_extract(`value`, '$') AS integer) FROM `settings` WHERE `key` = 'digest.lastSentAt'));
--> statement-breakpoint
DELETE FROM `settings` WHERE `key` IN ('ui.language', 'digest.lastSentAt');
--> statement-breakpoint
INSERT INTO `watches` (`user_id`, `product_id`, `target_price_cents`, `notes`, `archived_at`, `created_at`)
	SELECT 1, `id`, `target_price_cents`, `notes`, `archived_at`, `created_at` FROM `products`;
--> statement-breakpoint
INSERT INTO `store_sessions` (`user_id`, `store_id`, `session_encrypted`, `updated_at`)
	SELECT 1, `id`, `session_encrypted`, coalesce(`session_updated_at`, unixepoch('subsec') * 1000) FROM `stores` WHERE `session_encrypted` IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `__new_alerts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`kind` text NOT NULL,
	`threshold_cents` integer,
	`percent` real,
	`active` integer DEFAULT true NOT NULL,
	`last_fired_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_alerts` (`id`, `user_id`, `product_id`, `kind`, `threshold_cents`, `percent`, `active`, `last_fired_at`, `created_at`)
	SELECT `id`, 1, `product_id`, `kind`, `threshold_cents`, `percent`, `active`, `last_fired_at`, `created_at` FROM `alerts`;
--> statement-breakpoint
DROP TABLE `alerts`;
--> statement-breakpoint
ALTER TABLE `__new_alerts` RENAME TO `alerts`;
--> statement-breakpoint
CREATE TABLE `__new_notifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`product_id` integer,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`data` text,
	`delivered_via` text,
	`read_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_notifications` (`id`, `user_id`, `product_id`, `kind`, `title`, `body`, `data`, `delivered_via`, `read_at`, `created_at`)
	SELECT `id`, 1, `product_id`, `kind`, `title`, `body`, `data`, `delivered_via`, `read_at`, `created_at` FROM `notifications`;
--> statement-breakpoint
DROP TABLE `notifications`;
--> statement-breakpoint
ALTER TABLE `__new_notifications` RENAME TO `notifications`;
--> statement-breakpoint
CREATE INDEX `notifications_user_idx` ON `notifications` (`user_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `__new_push_subscriptions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`user_agent` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_push_subscriptions` (`id`, `user_id`, `endpoint`, `p256dh`, `auth`, `user_agent`, `created_at`)
	SELECT `id`, 1, `endpoint`, `p256dh`, `auth`, `user_agent`, `created_at` FROM `push_subscriptions`;
--> statement-breakpoint
DROP TABLE `push_subscriptions`;
--> statement-breakpoint
ALTER TABLE `__new_push_subscriptions` RENAME TO `push_subscriptions`;
--> statement-breakpoint
CREATE UNIQUE INDEX `push_subscriptions_endpoint_unique` ON `push_subscriptions` (`endpoint`);
--> statement-breakpoint
-- Nullable owner columns: added in place. Gier never deletes users, so ON DELETE is not needed here.
DROP INDEX `price_points_listing_idx`;
--> statement-breakpoint
ALTER TABLE `price_points` ADD `user_id` integer REFERENCES users(id);
--> statement-breakpoint
CREATE INDEX `price_points_listing_idx` ON `price_points` (`listing_id`,`user_id`,`observed_at`);
--> statement-breakpoint
ALTER TABLE `ai_calls` ADD `user_id` integer REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE `discovery_runs` ADD `user_id` integer REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `target_price_cents`;
--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `notes`;
--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `archived_at`;
--> statement-breakpoint
ALTER TABLE `stores` DROP COLUMN `session_encrypted`;
--> statement-breakpoint
ALTER TABLE `stores` DROP COLUMN `session_updated_at`;
