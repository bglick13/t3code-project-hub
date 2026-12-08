CREATE TABLE "relay_artifact_share_grants" (
	"id" varchar(36) PRIMARY KEY,
	"share_id" varchar(36) NOT NULL,
	"grant_type" varchar(16) NOT NULL,
	"principal_normalized" varchar(320) NOT NULL,
	"role" varchar(16) NOT NULL,
	"created_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_artifact_share_reports" (
	"id" varchar(36) PRIMARY KEY,
	"share_id" varchar(36) NOT NULL,
	"reporter_user_id" varchar(191),
	"reporter_ip_hash" varchar(64) NOT NULL,
	"reason" varchar(32) NOT NULL,
	"details" text NOT NULL,
	"created_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_artifact_shares" (
	"share_id" varchar(36) PRIMARY KEY,
	"share_token_hash" varchar(64) NOT NULL,
	"owner_user_id" varchar(191) NOT NULL,
	"environment_id" varchar(191) NOT NULL,
	"environment_public_key" text NOT NULL,
	"source_project_hash" varchar(64) NOT NULL,
	"source_artifact_id" varchar(191) NOT NULL,
	"slug" varchar(128) NOT NULL,
	"title" varchar(256) NOT NULL,
	"kind" varchar(32) NOT NULL,
	"mime_type" varchar(128) NOT NULL,
	"summary" text NOT NULL,
	"tags_json" jsonb NOT NULL,
	"owner_display_name" varchar(128),
	"access_mode" varchar(16) NOT NULL,
	"default_role" varchar(16) NOT NULL,
	"published_version" integer NOT NULL,
	"snapshot_seq" integer NOT NULL,
	"content_sha256" varchar(64) NOT NULL,
	"content_byte_size" integer NOT NULL,
	"r2_object_key" text NOT NULL,
	"comments_sync_cursor" bigint DEFAULT 0 NOT NULL,
	"revoked_at" varchar(64),
	"takedown_at" varchar(64),
	"takedown_reason" text,
	"created_at" varchar(64) NOT NULL,
	"updated_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_artifact_share_grants_unique" ON "relay_artifact_share_grants" ("share_id","grant_type","principal_normalized");--> statement-breakpoint
CREATE INDEX "idx_relay_artifact_share_grants_share" ON "relay_artifact_share_grants" ("share_id");--> statement-breakpoint
CREATE INDEX "idx_relay_artifact_share_reports_share" ON "relay_artifact_share_reports" ("share_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_artifact_shares_token_hash" ON "relay_artifact_shares" ("share_token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_artifact_shares_active_source" ON "relay_artifact_shares" ("owner_user_id","environment_id","environment_public_key","source_artifact_id") WHERE "revoked_at" is null;--> statement-breakpoint
CREATE INDEX "idx_relay_artifact_shares_owner" ON "relay_artifact_shares" ("owner_user_id","revoked_at");--> statement-breakpoint
CREATE INDEX "idx_relay_artifact_shares_env" ON "relay_artifact_shares" ("environment_id","environment_public_key","revoked_at");--> statement-breakpoint
ALTER TABLE "relay_artifact_share_grants" ADD CONSTRAINT "relay_artifact_share_grants_PmsKl6HNzJLI_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_artifact_shares"("share_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_artifact_share_reports" ADD CONSTRAINT "relay_artifact_share_reports_g4ImC9hXy9kq_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_artifact_shares"("share_id") ON DELETE CASCADE;