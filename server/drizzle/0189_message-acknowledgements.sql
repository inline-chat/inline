-- Every send waits while this waits for a table, so give up soon.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
CREATE TABLE "message_acknowledgements" (
	"chat_id" integer NOT NULL,
	"message_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"revision" integer NOT NULL,
	"cleared" boolean NOT NULL,
	CONSTRAINT "message_acknowledgements_pk" PRIMARY KEY("chat_id","message_id","user_id")
);
--> statement-breakpoint
-- Messages before users, the order a send writes them in: the other way round
-- this migration and a send can deadlock.
ALTER TABLE "message_acknowledgements" ADD CONSTRAINT "message_acknowledgements_message_fk" FOREIGN KEY ("chat_id","message_id") REFERENCES "public"."messages"("chat_id","message_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_acknowledgements" ADD CONSTRAINT "message_acknowledgements_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "message_acknowledgements_user_id_idx" ON "message_acknowledgements" USING btree ("user_id");
--> statement-breakpoint
-- Seed just the last known state per actor, including its retry fence. A
-- deleted target has no visible state to import. Never replay old moves.
INSERT INTO "message_acknowledgements" ("chat_id", "message_id", "user_id", "revision", "cleared")
SELECT a."chat_id", a."max_id", a."user_id", a."revision", a."cleared"
FROM "chat_acknowledgements" a
JOIN "messages" m ON m."chat_id" = a."chat_id" AND m."message_id" = a."max_id"
ON CONFLICT DO NOTHING;
