ALTER TABLE "app"."inbound_messages" ADD COLUMN "entry_params" jsonb;--> statement-breakpoint
ALTER TABLE "app"."passages" ADD COLUMN "entry_params" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "passages_entry_params" ON "app"."passages" USING gin ("entry_params" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "passages_with_entry_params" ON "app"."passages" USING btree ("started_at") WHERE "app"."passages"."entry_params" <> '{}'::jsonb;