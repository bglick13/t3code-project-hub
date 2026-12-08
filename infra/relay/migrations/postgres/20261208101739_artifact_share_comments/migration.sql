CREATE SEQUENCE "public"."relay_artifact_share_comments_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "relay_artifact_share_comments" (
	"id" varchar(36) PRIMARY KEY,
	"share_id" varchar(36) NOT NULL,
	"seq" bigint NOT NULL,
	"parent_comment_id" varchar(36),
	"origin" varchar(16) NOT NULL,
	"artifact_version" integer NOT NULL,
	"anchor_kind" varchar(16) NOT NULL,
	"anchor_quote" text DEFAULT '' NOT NULL,
	"anchor_prefix_context" text DEFAULT '' NOT NULL,
	"anchor_suffix_context" text DEFAULT '' NOT NULL,
	"anchor_start_offset" integer DEFAULT 0 NOT NULL,
	"anchor_end_offset" integer DEFAULT 0 NOT NULL,
	"author_user_id" varchar(191) NOT NULL,
	"author_display_name" varchar(128) NOT NULL,
	"author_email" varchar(320),
	"body" text NOT NULL,
	"resolved_at" varchar(64),
	"resolved_by" varchar(128),
	"hidden_at" varchar(64),
	"hidden_by" varchar(191),
	"deleted_at" varchar(64),
	"deleted_by" varchar(191),
	"hub_synced_at" varchar(64),
	"created_at" varchar(64) NOT NULL,
	"updated_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_relay_artifact_share_comments_share_seq" ON "relay_artifact_share_comments" ("share_id","seq");--> statement-breakpoint
CREATE INDEX "idx_relay_artifact_share_comments_share_created" ON "relay_artifact_share_comments" ("share_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_relay_artifact_share_comments_seq" ON "relay_artifact_share_comments" ("seq");--> statement-breakpoint
CREATE INDEX "idx_relay_artifact_share_comments_author" ON "relay_artifact_share_comments" ("author_user_id");--> statement-breakpoint
ALTER TABLE "relay_artifact_share_comments" ADD CONSTRAINT "relay_artifact_share_comments_PC7dW5O9bdEV_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_artifact_shares"("share_id") ON DELETE CASCADE;