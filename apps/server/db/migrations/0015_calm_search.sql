ALTER TABLE `searches` ADD `detection_mode` text DEFAULT 'live' NOT NULL;--> statement-breakpoint
ALTER TABLE `searches` ADD `calm_interval_minutes` integer DEFAULT 5 NOT NULL;