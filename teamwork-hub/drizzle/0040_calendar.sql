CREATE TABLE "anywhere_after_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"event_id" uuid,
	"occurrence_date" date NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"participated" text NOT NULL,
	"sport_log_id" uuid,
	"went_well" text,
	"improve" text,
	"played_rating" integer,
	"hurt" boolean,
	"body_report_id" uuid,
	"soreness" integer,
	"fatigue" integer,
	"coach_note" text,
	"question_set_version" integer NOT NULL,
	"logged_by" uuid,
	"logged_as" text DEFAULT 'athlete' NOT NULL,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" uuid,
	"review_note" text,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "anywhere_calendar_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"label" text NOT NULL,
	"content" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"url_enc" text,
	"url_host" text NOT NULL,
	"url_tail" text NOT NULL,
	"pending_url_enc" text,
	"pending_url_host" text,
	"pending_url_tail" text,
	"staged" jsonb,
	"last_fetched_at" timestamp with time zone,
	"last_ok_at" timestamp with time zone,
	"last_error" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"backoff_until" timestamp with time zone,
	"last_manual_refresh_at" timestamp with time zone,
	"created_by" uuid,
	"removed_at" timestamp with time zone,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "anywhere_training_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"weekly_sessions" integer NOT NULL,
	"set_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "anywhere_season_events" ALTER COLUMN "season_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "anywhere_season_events" ADD COLUMN "calendar_link_id" uuid;--> statement-breakpoint
ALTER TABLE "anywhere_season_events" ADD COLUMN "kind_pinned" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_event_id_anywhere_season_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."anywhere_season_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_sport_log_id_anywhere_sport_logs_id_fk" FOREIGN KEY ("sport_log_id") REFERENCES "public"."anywhere_sport_logs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_body_report_id_body_region_reports_id_fk" FOREIGN KEY ("body_report_id") REFERENCES "public"."body_region_reports"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_logged_by_users_id_fk" FOREIGN KEY ("logged_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_calendar_links_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_calendar_links_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_training_targets" ADD CONSTRAINT "anywhere_training_targets_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anywhere_training_targets" ADD CONSTRAINT "anywhere_training_targets_set_by_users_id_fk" FOREIGN KEY ("set_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "anywhere_after_checks_event_uq" ON "anywhere_after_checks" USING btree ("event_id","occurrence_date");--> statement-breakpoint
CREATE INDEX "anywhere_after_checks_athlete_idx" ON "anywhere_after_checks" USING btree ("org_id","athlete_id","occurrence_date");--> statement-breakpoint
CREATE INDEX "anywhere_after_checks_review_idx" ON "anywhere_after_checks" USING btree ("org_id","reviewed_at");--> statement-breakpoint
CREATE INDEX "anywhere_cal_links_athlete_idx" ON "anywhere_calendar_links" USING btree ("org_id","athlete_id","status");--> statement-breakpoint
CREATE INDEX "anywhere_cal_links_due_idx" ON "anywhere_calendar_links" USING btree ("org_id","status","last_fetched_at");--> statement-breakpoint
CREATE UNIQUE INDEX "anywhere_training_targets_athlete_uq" ON "anywhere_training_targets" USING btree ("org_id","athlete_id");--> statement-breakpoint
ALTER TABLE "anywhere_season_events" ADD CONSTRAINT "anywhere_season_events_calendar_link_id_anywhere_calendar_links_id_fk" FOREIGN KEY ("calendar_link_id") REFERENCES "public"."anywhere_calendar_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "anywhere_events_link_uid_uq" ON "anywhere_season_events" USING btree ("calendar_link_id","ics_uid");--> statement-breakpoint
-- ===== Hand-written calendar constraints (re-append after regenerating this file) =====
ALTER TABLE "anywhere_season_events" DROP CONSTRAINT "anywhere_events_kind_ck";--> statement-breakpoint
ALTER TABLE "anywhere_season_events" ADD CONSTRAINT "anywhere_events_kind_ck" CHECK ("kind" IN ('game','practice','tournament','travel','rest','private_training','school_workout','other'));--> statement-breakpoint
ALTER TABLE "anywhere_season_events" ADD CONSTRAINT "anywhere_events_owner_ck" CHECK (num_nonnulls("season_id", "calendar_link_id") = 1);--> statement-breakpoint
ALTER TABLE "anywhere_sport_logs" DROP CONSTRAINT "anywhere_sport_logs_kind_ck";--> statement-breakpoint
ALTER TABLE "anywhere_sport_logs" ADD CONSTRAINT "anywhere_sport_logs_kind_ck" CHECK ("kind" IN ('practice','game','private_training','school_workout'));--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_cal_links_content_ck" CHECK ("content" IN ('team','private_training','school_workout','mixed'));--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_cal_links_status_ck" CHECK ("status" IN ('pending','active','removed'));--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_cal_links_label_ck" CHECK (char_length("label") BETWEEN 1 AND 60);--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_cal_links_display_ck" CHECK (char_length("url_host") BETWEEN 1 AND 255 AND char_length("url_tail") <= 4 AND ("pending_url_tail" IS NULL OR char_length("pending_url_tail") <= 4));--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_cal_links_secret_ck" CHECK (("url_enc" IS NULL OR "url_enc" LIKE 'v1.%') AND ("pending_url_enc" IS NULL OR "pending_url_enc" LIKE 'v1.%'));--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_cal_links_removed_ck" CHECK ("status" <> 'removed' OR ("url_enc" IS NULL AND "pending_url_enc" IS NULL AND "staged" IS NULL));--> statement-breakpoint
ALTER TABLE "anywhere_calendar_links" ADD CONSTRAINT "anywhere_cal_links_failures_ck" CHECK ("consecutive_failures" >= 0);--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_kind_ck" CHECK ("kind" IN ('practice','game','tournament','private_training','school_workout'));--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_participated_ck" CHECK ("participated" IN ('yes','cancelled','did_not_go'));--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_played_ck" CHECK ("played_rating" IS NULL OR ("played_rating" BETWEEN 1 AND 5 AND "kind" IN ('game','tournament')));--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_soreness_ck" CHECK ("soreness" IS NULL OR "soreness" BETWEEN 0 AND 10);--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_fatigue_ck" CHECK ("fatigue" IS NULL OR "fatigue" BETWEEN 1 AND 5);--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_version_ck" CHECK ("question_set_version" >= 1);--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_logged_as_ck" CHECK ("logged_as" IN ('athlete','guardian','staff'));--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_text_ck" CHECK (("went_well" IS NULL OR char_length("went_well") <= 300) AND ("improve" IS NULL OR char_length("improve") <= 300) AND ("coach_note" IS NULL OR char_length("coach_note") <= 300));--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_absent_ck" CHECK ("participated" = 'yes' OR ("sport_log_id" IS NULL AND "played_rating" IS NULL AND "soreness" IS NULL AND "fatigue" IS NULL AND "hurt" IS NULL AND "body_report_id" IS NULL AND "went_well" IS NULL AND "improve" IS NULL));--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_spot_ck" CHECK ("body_report_id" IS NULL OR "hurt" IS TRUE);--> statement-breakpoint
ALTER TABLE "anywhere_training_targets" ADD CONSTRAINT "anywhere_training_targets_ck" CHECK ("weekly_sessions" BETWEEN 0 AND 14);--> statement-breakpoint
ALTER TABLE "anywhere_after_checks" ADD CONSTRAINT "anywhere_after_checks_review_ck" CHECK (("reviewed_at" IS NULL AND "reviewed_by" IS NULL AND "review_note" IS NULL) OR ("reviewed_at" IS NOT NULL AND "reviewed_by" IS NOT NULL AND ("review_note" IS NULL OR char_length("review_note") BETWEEN 1 AND 300)));
