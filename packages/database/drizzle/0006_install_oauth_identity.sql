ALTER TABLE "oauth_states" ADD COLUMN "discord_user_id" text;
--> statement-breakpoint
CREATE INDEX "oauth_states_discord_user_id_idx" ON "oauth_states" USING btree ("discord_user_id");
