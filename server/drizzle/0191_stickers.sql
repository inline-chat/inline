CREATE TABLE "sticker_packs" (
	"id" bigint PRIMARY KEY NOT NULL,
	"slug" varchar(16) NOT NULL,
	"title" text NOT NULL,
	"creator_id" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"telegram_name" varchar(64),
	"source_url" text,
	"rights_confirmed_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"refreshed_at" timestamp (3) with time zone,
	"deleted_at" timestamp (3) with time zone,
	"taken_down_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "sticker_reports" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"pack_id" bigint NOT NULL,
	"user_id" integer NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stickers" (
	"id" bigint PRIMARY KEY NOT NULL,
	"pack_id" bigint NOT NULL,
	"position" integer,
	"emojis" text NOT NULL,
	"keywords" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"source_document_id" bigint,
	"telegram_file_id" text,
	"telegram_unique_id" varchar(64),
	"format" text,
	"width" integer,
	"height" integer,
	"file_id" integer,
	"photo_id" bigint,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_sticker_packs" (
	"user_id" integer NOT NULL,
	"pack_id" bigint NOT NULL,
	"position" integer NOT NULL,
	"added_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_sticker_packs_pkey" PRIMARY KEY("user_id","pack_id")
);
--> statement-breakpoint
CREATE TABLE "user_stickers" (
	"user_id" integer NOT NULL,
	"sticker_id" bigint NOT NULL,
	"favorite_at" timestamp (3) with time zone,
	"used_at" timestamp (3) with time zone,
	CONSTRAINT "user_stickers_pkey" PRIMARY KEY("user_id","sticker_id")
);
--> statement-breakpoint
ALTER TABLE "sticker_packs" ADD CONSTRAINT "sticker_packs_creator_id_users_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sticker_reports" ADD CONSTRAINT "sticker_reports_pack_id_sticker_packs_id_fk" FOREIGN KEY ("pack_id") REFERENCES "public"."sticker_packs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sticker_reports" ADD CONSTRAINT "sticker_reports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stickers" ADD CONSTRAINT "stickers_pack_id_sticker_packs_id_fk" FOREIGN KEY ("pack_id") REFERENCES "public"."sticker_packs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stickers" ADD CONSTRAINT "stickers_source_document_id_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stickers" ADD CONSTRAINT "stickers_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stickers" ADD CONSTRAINT "stickers_photo_id_photos_id_fk" FOREIGN KEY ("photo_id") REFERENCES "public"."photos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_sticker_packs" ADD CONSTRAINT "user_sticker_packs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_sticker_packs" ADD CONSTRAINT "user_sticker_packs_pack_id_sticker_packs_id_fk" FOREIGN KEY ("pack_id") REFERENCES "public"."sticker_packs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_stickers" ADD CONSTRAINT "user_stickers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_stickers" ADD CONSTRAINT "user_stickers_sticker_id_stickers_id_fk" FOREIGN KEY ("sticker_id") REFERENCES "public"."stickers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sticker_packs_slug_unique" ON "sticker_packs" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "sticker_packs_telegram_name_unique" ON "sticker_packs" USING btree ("telegram_name");--> statement-breakpoint
CREATE INDEX "sticker_packs_creator_id_idx" ON "sticker_packs" USING btree ("creator_id");--> statement-breakpoint
CREATE INDEX "sticker_reports_pack_id_user_id_idx" ON "sticker_reports" USING btree ("pack_id","user_id");--> statement-breakpoint
CREATE INDEX "stickers_pack_id_position_idx" ON "stickers" USING btree ("pack_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "stickers_pack_id_telegram_unique_id_unique" ON "stickers" USING btree ("pack_id","telegram_unique_id");--> statement-breakpoint
CREATE INDEX "stickers_due_at_idx" ON "stickers" USING btree ("due_at") WHERE "stickers"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "user_sticker_packs_pack_id_idx" ON "user_sticker_packs" USING btree ("pack_id");--> statement-breakpoint
-- The GIF migration needs this lock too, and may run in the same transaction. Taken here, it isn't waited for
-- while messages is locked.
LOCK TABLE "videos" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- Last, because it locks every message until the migration ends.
ALTER TABLE "messages" ADD COLUMN "sticker_id" bigint;