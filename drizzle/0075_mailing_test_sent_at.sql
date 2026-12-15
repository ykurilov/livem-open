ALTER TABLE "app"."mailings" ADD COLUMN "test_sent_at" timestamp with time zone;--> statement-breakpoint
UPDATE "app"."mailings" SET "test_sent_at" = "created_at" WHERE "test_person_id" IS NOT NULL;
