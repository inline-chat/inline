CREATE TABLE "gifs" (
	"id" bigint PRIMARY KEY NOT NULL,
	"video_id" bigint NOT NULL,
	"provider" varchar(32),
	"provider_id" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gifs_video_id_unique" UNIQUE("video_id")
);
--> statement-breakpoint
CREATE TABLE "library_gifs" (
	"gif_id" bigint PRIMARY KEY NOT NULL,
	"title" varchar(100) NOT NULL,
	"keywords" text[] DEFAULT '{}' NOT NULL,
	"search_text" text NOT NULL,
	"added_by" integer NOT NULL,
	"published_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saved_gifs" (
	"user_id" integer NOT NULL,
	"gif_id" bigint NOT NULL,
	"used_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_gifs_pkey" PRIMARY KEY("user_id","gif_id")
);
--> statement-breakpoint
ALTER TABLE "gifs" ADD CONSTRAINT "gifs_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_gifs" ADD CONSTRAINT "library_gifs_gif_id_gifs_id_fk" FOREIGN KEY ("gif_id") REFERENCES "public"."gifs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_gifs" ADD CONSTRAINT "library_gifs_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_gifs" ADD CONSTRAINT "saved_gifs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_gifs" ADD CONSTRAINT "saved_gifs_gif_id_gifs_id_fk" FOREIGN KEY ("gif_id") REFERENCES "public"."gifs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_gifs_published_at_idx" ON "library_gifs" USING btree ("published_at");--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "remote_video" "bytea";