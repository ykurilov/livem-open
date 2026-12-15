CREATE TABLE "app"."senler_subscribe_attempts" (
	"passage_id" uuid PRIMARY KEY NOT NULL,
	"group_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."senler_subscribe_attempts" ADD CONSTRAINT "senler_subscribe_attempts_passage_id_passages_id_fk" FOREIGN KEY ("passage_id") REFERENCES "app"."passages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Прохождения последних суток по ссылке в боте ВК с Senler остаются подметаемыми: попытка — с группой на сейчас и временем старта
INSERT INTO "app"."senler_subscribe_attempts" ("passage_id", "group_id", "created_at")
SELECT p."id", COALESCE(g."group_id", c."default_group_id"), p."started_at"
FROM "app"."passages" p
INNER JOIN "app"."people" pe ON pe."id" = p."person_id"
INNER JOIN "app"."senler_connections" c ON c."bot_id" = pe."bot_id"
LEFT JOIN "app"."senler_lead_magnet_groups" g ON g."bot_id" = pe."bot_id" AND g."lead_magnet_id" = p."lead_magnet_id"
WHERE pe."channel" = 'vk'
  AND p."entry_link_id" IS NOT NULL
  AND p."started_at" > now() - interval '24 hours'
  AND COALESCE(g."group_id", c."default_group_id") IS NOT NULL
  AND EXISTS (SELECT 1 FROM "app"."inbound_messages" i WHERE i."passage_id" = p."id" AND i."kind" = 'message' AND i."start_code" IS NOT NULL)
ON CONFLICT ("passage_id") DO NOTHING;
