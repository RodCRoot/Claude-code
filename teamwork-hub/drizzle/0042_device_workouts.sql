CREATE TABLE "device_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"device_label" text NOT NULL,
	"token_hash" text,
	"consent_by" uuid NOT NULL,
	"consent_as" text NOT NULL,
	"consent_version" text NOT NULL,
	"consent_at" timestamp with time zone NOT NULL,
	"paired_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_sync_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"revoked_via" text,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device_pairing_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"code_hash" text NOT NULL,
	"created_by" uuid NOT NULL,
	"consent_as" text NOT NULL,
	"consent_version" text NOT NULL,
	"consent_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"connection_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device_workouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"connection_id" uuid,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"activity_type" text NOT NULL,
	"activity_type_raw" text,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"local_date" date NOT NULL,
	"duration_seconds" integer NOT NULL,
	"avg_heart_rate" integer,
	"max_heart_rate" integer,
	"active_energy_kcal" integer,
	"distance_meters" integer,
	"source_name" text,
	"match_state" text DEFAULT 'unmatched' NOT NULL,
	"matched_event_id" uuid,
	"matched_event_date" date,
	"matched_booking_id" uuid,
	"matched_activity_session_id" uuid,
	"matched_workout_id" uuid,
	"match_decided_by" uuid,
	"match_decided_at" timestamp with time zone,
	"duplicate_of_id" uuid,
	"activity_session_id" uuid,
	"rated_by" uuid,
	"rated_as" text,
	"rated_at" timestamp with time zone,
	"received_at" timestamp with time zone NOT NULL,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "device_connections" ADD CONSTRAINT "device_connections_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_connections" ADD CONSTRAINT "device_connections_consent_by_users_id_fk" FOREIGN KEY ("consent_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_connections" ADD CONSTRAINT "device_connections_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD CONSTRAINT "device_pairing_codes_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD CONSTRAINT "device_pairing_codes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD CONSTRAINT "device_pairing_codes_connection_id_device_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."device_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_connection_id_device_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."device_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_matched_event_id_anywhere_season_events_id_fk" FOREIGN KEY ("matched_event_id") REFERENCES "public"."anywhere_season_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_matched_booking_id_bookings_id_fk" FOREIGN KEY ("matched_booking_id") REFERENCES "public"."bookings"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_matched_activity_session_id_activity_sessions_id_fk" FOREIGN KEY ("matched_activity_session_id") REFERENCES "public"."activity_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_matched_workout_id_workouts_id_fk" FOREIGN KEY ("matched_workout_id") REFERENCES "public"."workouts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_match_decided_by_users_id_fk" FOREIGN KEY ("match_decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_duplicate_of_id_device_workouts_id_fk" FOREIGN KEY ("duplicate_of_id") REFERENCES "public"."device_workouts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_activity_session_id_activity_sessions_id_fk" FOREIGN KEY ("activity_session_id") REFERENCES "public"."activity_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_rated_by_users_id_fk" FOREIGN KEY ("rated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "device_connections_token_uq" ON "device_connections" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "device_connections_athlete_idx" ON "device_connections" USING btree ("org_id","athlete_id","revoked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "device_pairing_codes_hash_uq" ON "device_pairing_codes" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "device_pairing_codes_athlete_idx" ON "device_pairing_codes" USING btree ("org_id","athlete_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "device_workouts_external_uq" ON "device_workouts" USING btree ("org_id","athlete_id","provider","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "device_workouts_activity_uq" ON "device_workouts" USING btree ("activity_session_id");--> statement-breakpoint
CREATE INDEX "device_workouts_athlete_idx" ON "device_workouts" USING btree ("org_id","athlete_id","local_date");--> statement-breakpoint
CREATE INDEX "device_workouts_event_idx" ON "device_workouts" USING btree ("matched_event_id","matched_event_date");--> statement-breakpoint
ALTER TABLE "device_connections" ADD CONSTRAINT "device_connections_provider_ck" CHECK ("provider" IN ('apple_health','fitbit','garmin','google_health','samsung_health'));--> statement-breakpoint
ALTER TABLE "device_connections" ADD CONSTRAINT "device_connections_consent_ck" CHECK ("consent_as" IN ('athlete','guardian') AND char_length(btrim("consent_version")) BETWEEN 1 AND 40);--> statement-breakpoint
ALTER TABLE "device_connections" ADD CONSTRAINT "device_connections_label_ck" CHECK (char_length(btrim("device_label")) BETWEEN 1 AND 60);--> statement-breakpoint
ALTER TABLE "device_connections" ADD CONSTRAINT "device_connections_token_ck" CHECK ("token_hash" IS NULL OR "token_hash" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "device_connections" ADD CONSTRAINT "device_connections_revoked_ck" CHECK (("revoked_at" IS NULL AND "token_hash" IS NOT NULL AND "revoked_via" IS NULL AND "revoked_by" IS NULL) OR ("revoked_at" IS NOT NULL AND "token_hash" IS NULL AND (("revoked_via" = 'app' AND "revoked_by" IS NULL) OR ("revoked_via" IN ('family','staff') AND "revoked_by" IS NOT NULL))));--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD CONSTRAINT "device_pairing_codes_provider_ck" CHECK ("provider" IN ('apple_health','fitbit','garmin','google_health','samsung_health'));--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD CONSTRAINT "device_pairing_codes_consent_ck" CHECK ("consent_as" IN ('athlete','guardian') AND char_length(btrim("consent_version")) BETWEEN 1 AND 40);--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD CONSTRAINT "device_pairing_codes_hash_ck" CHECK ("code_hash" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD CONSTRAINT "device_pairing_codes_expiry_ck" CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '10 minutes');--> statement-breakpoint
ALTER TABLE "device_pairing_codes" ADD CONSTRAINT "device_pairing_codes_used_ck" CHECK (("used_at" IS NULL) = ("connection_id" IS NULL));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_provider_ck" CHECK ("provider" IN ('apple_health','fitbit','garmin','google_health','samsung_health'));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_type_ck" CHECK ("activity_type" IN ('running','walking','hiking','cycling','swimming','rowing','strength_training','core_training','hiit','cross_training','flexibility','jump_rope','stair_climbing','elliptical','basketball','soccer','football','baseball','softball','volleyball','tennis','pickleball','lacrosse','hockey','track_and_field','wrestling','martial_arts','gymnastics','golf','dance','other'));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_type_raw_ck" CHECK ("activity_type_raw" IS NULL OR ("activity_type" = 'other' AND char_length("activity_type_raw") BETWEEN 1 AND 60));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_text_ck" CHECK (char_length("external_id") BETWEEN 1 AND 128 AND ("source_name" IS NULL OR char_length("source_name") BETWEEN 1 AND 80));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_times_ck" CHECK ("ended_at" > "started_at" AND "ended_at" - "started_at" <= interval '24 hours');--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_duration_ck" CHECK ("duration_seconds" BETWEEN 1 AND 86400 AND "duration_seconds" <= extract(epoch FROM ("ended_at" - "started_at")) + 60);--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_heart_rate_ck" CHECK (("avg_heart_rate" IS NULL OR "avg_heart_rate" BETWEEN 25 AND 250) AND ("max_heart_rate" IS NULL OR "max_heart_rate" BETWEEN 25 AND 250) AND ("avg_heart_rate" IS NULL OR "max_heart_rate" IS NULL OR "avg_heart_rate" <= "max_heart_rate"));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_no_zero_ck" CHECK (("active_energy_kcal" IS NULL OR "active_energy_kcal" BETWEEN 1 AND 20000) AND ("distance_meters" IS NULL OR "distance_meters" BETWEEN 1 AND 1000000));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_match_state_ck" CHECK ("match_state" IN ('unmatched','auto','person','detached'));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_one_target_ck" CHECK (num_nonnulls("matched_event_id", "matched_booking_id", "matched_activity_session_id", "matched_workout_id") <= 1 AND ("matched_event_id" IS NULL OR "matched_event_date" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_alone_ck" CHECK ("match_state" NOT IN ('unmatched','detached') OR (num_nonnulls("matched_event_id", "matched_booking_id", "matched_activity_session_id", "matched_workout_id") = 0 AND "matched_event_date" IS NULL));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_decided_ck" CHECK (("match_state" IN ('person','detached')) = ("match_decided_by" IS NOT NULL) AND ("match_decided_by" IS NULL) = ("match_decided_at" IS NULL));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_own_load_ck" CHECK ("activity_session_id" IS NULL OR ("match_state" IN ('unmatched','detached') AND "duplicate_of_id" IS NULL AND "rated_by" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_rated_ck" CHECK (("rated_by" IS NULL) = ("rated_at" IS NULL) AND ("rated_by" IS NULL) = ("rated_as" IS NULL) AND ("rated_as" IS NULL OR "rated_as" IN ('athlete','guardian','staff')));--> statement-breakpoint
ALTER TABLE "device_workouts" ADD CONSTRAINT "device_workouts_duplicate_ck" CHECK ("duplicate_of_id" IS NULL OR ("duplicate_of_id" <> "id" AND "match_state" = 'unmatched'));
