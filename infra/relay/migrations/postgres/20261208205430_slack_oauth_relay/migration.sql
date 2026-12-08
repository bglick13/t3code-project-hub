CREATE TABLE "relay_slack_installations" (
	"installation_id" varchar(36) PRIMARY KEY,
	"team_id" varchar(64) NOT NULL,
	"slack_user_id" varchar(64) NOT NULL,
	"owner_user_id" varchar(191) NOT NULL,
	"environment_id" varchar(191) NOT NULL,
	"environment_public_key" text NOT NULL,
	"status" varchar(32) NOT NULL,
	"dm_channel_id" varchar(64),
	"home_channels_json" jsonb DEFAULT '[]' NOT NULL,
	"completed_attempt_id" varchar(128),
	"last_offline_notice_at" varchar(64),
	"created_at" varchar(64) NOT NULL,
	"updated_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_slack_oauth_states" (
	"state_id" varchar(36) PRIMARY KEY,
	"launch_token_hash" varchar(64) NOT NULL,
	"state_hash" varchar(64),
	"csrf_nonce_hash" varchar(64),
	"owner_user_id" varchar(191) NOT NULL,
	"environment_id" varchar(191) NOT NULL,
	"environment_public_key" text NOT NULL,
	"client_attempt_id" varchar(128) NOT NULL,
	"return_surface" varchar(16) NOT NULL,
	"launch_consumed_at" varchar(64),
	"expires_at" varchar(64) NOT NULL,
	"consumed_at" varchar(64),
	"created_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_slack_thread_routes" (
	"team_id" varchar(64),
	"channel_id" varchar(64),
	"thread_ts" varchar(64),
	"installation_id" varchar(36) NOT NULL,
	"environment_id" varchar(191) NOT NULL,
	"authorized_message_ts_json" jsonb DEFAULT '[]' NOT NULL,
	"last_inbound_at" varchar(64),
	"last_offline_notice_at" varchar(64),
	"expires_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_slack_thread_routes_pkey" PRIMARY KEY("team_id","channel_id","thread_ts")
);
--> statement-breakpoint
CREATE TABLE "relay_slack_workspaces" (
	"team_id" varchar(64) PRIMARY KEY,
	"team_name" text NOT NULL,
	"app_id" varchar(64) NOT NULL,
	"bot_user_id" varchar(64) NOT NULL,
	"bot_token_ciphertext" text,
	"bot_token_iv" varchar(64),
	"token_key_version" integer DEFAULT 1 NOT NULL,
	"scopes" text NOT NULL,
	"status" varchar(32) NOT NULL,
	"installed_at" varchar(64) NOT NULL,
	"revoked_at" varchar(64),
	"updated_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_slack_installations_active_team_user" ON "relay_slack_installations" ("team_id","slack_user_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_slack_installations_env" ON "relay_slack_installations" ("environment_id","environment_public_key");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_installations_owner" ON "relay_slack_installations" ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_installations_team" ON "relay_slack_installations" ("team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_slack_oauth_states_launch_token_hash" ON "relay_slack_oauth_states" ("launch_token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_slack_oauth_states_state_hash" ON "relay_slack_oauth_states" ("state_hash");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_oauth_states_owner" ON "relay_slack_oauth_states" ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_oauth_states_expires" ON "relay_slack_oauth_states" ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_thread_routes_installation" ON "relay_slack_thread_routes" ("installation_id");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_thread_routes_expires" ON "relay_slack_thread_routes" ("expires_at");--> statement-breakpoint
ALTER TABLE "relay_slack_installations" ADD CONSTRAINT "relay_slack_installations_gWbcvAmUuvv4_fkey" FOREIGN KEY ("team_id") REFERENCES "relay_slack_workspaces"("team_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_slack_thread_routes" ADD CONSTRAINT "relay_slack_thread_routes_Zy2C8Hw64BYT_fkey" FOREIGN KEY ("installation_id") REFERENCES "relay_slack_installations"("installation_id") ON DELETE CASCADE;