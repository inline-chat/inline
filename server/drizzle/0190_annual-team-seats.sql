CREATE TABLE "billing_invoices" (
	"id" varchar(255) PRIMARY KEY NOT NULL,
	"order_id" varchar(64) NOT NULL,
	"payment_intent_id" varchar(255),
	"reason" varchar(64) NOT NULL,
	"period_start" timestamp (3) with time zone NOT NULL,
	"period_end" timestamp (3) with time zone NOT NULL,
	"quantity" integer NOT NULL,
	"previous_quantity" integer,
	"paid_at" timestamp (3) with time zone,
	"refunded_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "billing_team_seats" (
	"subscription_id" integer PRIMARY KEY NOT NULL,
	"period_end" timestamp (3) with time zone NOT NULL,
	"paid_user_ids" integer[] NOT NULL,
	"provisional_user_ids" integer[] NOT NULL,
	"review_by" timestamp (3) with time zone,
	"target" integer NOT NULL,
	"review_key" varchar(64) NOT NULL,
	"status" varchar(32) NOT NULL,
	"opened_at" timestamp (3) with time zone,
	"invoice_id" varchar(255),
	"checked_at" timestamp (3) with time zone
);
--> statement-breakpoint
ALTER TABLE "billing_orders" ADD COLUMN "revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_order_id_billing_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."billing_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_team_seats" ADD CONSTRAINT "billing_team_seats_subscription_id_billing_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."billing_subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_invoices_order_term_idx" ON "billing_invoices" USING btree ("order_id","period_end");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_invoices_payment_intent_unique" ON "billing_invoices" USING btree ("payment_intent_id");