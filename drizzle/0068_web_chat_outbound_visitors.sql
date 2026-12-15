CREATE TABLE "app"."web_chat_outbound_visitors" (
	"outbound_message_id" uuid PRIMARY KEY NOT NULL,
	"visitor_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."web_chat_outbound_visitors" ADD CONSTRAINT "web_chat_outbound_visitors_outbound_message_id_outbound_messages_id_fk" FOREIGN KEY ("outbound_message_id") REFERENCES "app"."outbound_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."web_chat_outbound_visitors" ADD CONSTRAINT "web_chat_outbound_visitors_visitor_id_web_chat_visitors_id_fk" FOREIGN KEY ("visitor_id") REFERENCES "app"."web_chat_visitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_chat_outbound_visitors_visitor" ON "app"."web_chat_outbound_visitors" USING btree ("visitor_id");