ALTER TABLE "app"."alerts" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
-- Прежние строки — тревоги, которые уже ушли
UPDATE "app"."alerts" SET "sent_at" = "last_sent_at";
