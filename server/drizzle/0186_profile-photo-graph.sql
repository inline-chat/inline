ALTER TABLE "users" ADD COLUMN "photo_id" bigint;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "photo_stripped" "bytea";--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_photo_id_photos_id_fk" FOREIGN KEY ("photo_id") REFERENCES "public"."photos"("id") ON DELETE no action ON UPDATE no action;