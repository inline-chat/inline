CREATE TABLE "schedule_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"schedule_id" bigint NOT NULL,
	"occurrence" integer NOT NULL,
	"due_at" timestamp (3) NOT NULL,
	"status" smallint DEFAULT 0 NOT NULL,
	"reason" smallint,
	"random_id" bigint NOT NULL,
	"reserved_chat_id" integer,
	"chat_id" integer,
	"message_id" integer,
	"posted_at" timestamp (3),
	"missed_count" integer DEFAULT 0 NOT NULL,
	"date" timestamp (3) DEFAULT now() NOT NULL,
	CONSTRAINT "schedule_runs_occurrence_unique" UNIQUE("schedule_id","occurrence")
);
--> statement-breakpoint
CREATE TABLE "schedules" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"owner_user_id" integer NOT NULL,
	"chat_id" integer NOT NULL,
	"scope" smallint DEFAULT 1 NOT NULL,
	"run_at" timestamp (3),
	"rule" jsonb,
	"delivery" jsonb NOT NULL,
	"text_encrypted" text,
	"entities_encrypted" "bytea",
	"forward_from_chat_id" integer,
	"forward_message_id" integer,
	"reply_to_message_id" integer,
	"silent" boolean DEFAULT false NOT NULL,
	"title_encrypted" text,
	"created_via" jsonb,
	"random_id" bigint NOT NULL,
	"state" smallint DEFAULT 1 NOT NULL,
	"pause_reason" smallint,
	"next_run_at" timestamp (3),
	"run_count" integer DEFAULT 0 NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"lease_owner" varchar(36),
	"lease_until" timestamp (3),
	"date" timestamp (3) DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) DEFAULT now() NOT NULL,
	CONSTRAINT "schedules_owner_random_id_unique" UNIQUE("owner_user_id","random_id"),
	CONSTRAINT "schedules_one_timing" CHECK (("schedules"."run_at" IS NULL) <> ("schedules"."rule" IS NULL)),
	CONSTRAINT "schedules_one_content" CHECK (("schedules"."text_encrypted" IS NULL) <> ("schedules"."forward_message_id" IS NULL) AND ("schedules"."forward_message_id" IS NULL) = ("schedules"."forward_from_chat_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "schedule_id" bigint;--> statement-breakpoint
ALTER TABLE "schedule_runs" ADD CONSTRAINT "schedule_runs_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "schedule_runs_pending_idx" ON "schedule_runs" USING btree ("schedule_id") WHERE "schedule_runs"."status" = 0;--> statement-breakpoint
CREATE INDEX "schedules_due_idx" ON "schedules" USING btree ("next_run_at") WHERE "schedules"."state" = 1;--> statement-breakpoint
CREATE INDEX "schedules_chat_idx" ON "schedules" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "schedules_owner_idx" ON "schedules" USING btree ("owner_user_id");