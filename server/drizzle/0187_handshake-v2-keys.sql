CREATE TABLE "inline_protocol_server_keys" (
	"key_id" "bytea" PRIMARY KEY NOT NULL,
	"suite" smallint NOT NULL,
	"public_key" "bytea" NOT NULL,
	"seed_encrypted" "bytea" NOT NULL,
	"key_encryption_key_id" varchar(32) NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp (3) with time zone,
	CONSTRAINT "inline_protocol_server_keys_id_length" CHECK (octet_length("inline_protocol_server_keys"."key_id") = 8),
	CONSTRAINT "inline_protocol_server_keys_seed_length" CHECK (octet_length("inline_protocol_server_keys"."seed_encrypted") = 60),
	CONSTRAINT "inline_protocol_server_keys_public_length" CHECK ("inline_protocol_server_keys"."suite" <> 1 or octet_length("inline_protocol_server_keys"."public_key") = 1665)
);
--> statement-breakpoint
ALTER TABLE "inline_protocol_auth_keys" ADD COLUMN "suite" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inline_protocol_auth_keys" ADD COLUMN "moved_to_auth_key_id" "bytea";