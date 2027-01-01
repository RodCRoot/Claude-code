CREATE TABLE "athlete_school_calendars" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"school_calendar_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "athlete_school_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"school_name" text NOT NULL,
	"label" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"type" text NOT NULL,
	"created_by" uuid,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "school_calendar_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"school_calendar_id" uuid NOT NULL,
	"label" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"type" text NOT NULL,
	"origin" text NOT NULL,
	"feed_uid" text,
	"suggested" boolean DEFAULT false NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "school_calendars" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"school_year" text NOT NULL,
	"feed_url_enc" text,
	"feed_host" text,
	"feed_tail" text,
	"source_page_url" text,
	"last_refreshed_at" timestamp with time zone,
	"last_refresh_status" text,
	"last_refresh_message" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "athlete_school_calendars" ADD CONSTRAINT "athlete_school_calendars_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "athlete_school_calendars" ADD CONSTRAINT "athlete_school_calendars_school_calendar_id_school_calendars_id_fk" FOREIGN KEY ("school_calendar_id") REFERENCES "public"."school_calendars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "athlete_school_calendars" ADD CONSTRAINT "athlete_school_calendars_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "athlete_school_periods" ADD CONSTRAINT "athlete_school_periods_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "athlete_school_periods" ADD CONSTRAINT "athlete_school_periods_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_calendar_periods_school_calendar_id_school_calendars_id_fk" FOREIGN KEY ("school_calendar_id") REFERENCES "public"."school_calendars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_calendar_periods_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "school_calendars" ADD CONSTRAINT "school_calendars_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "athlete_school_calendars_uq" ON "athlete_school_calendars" USING btree ("athlete_id","school_calendar_id");--> statement-breakpoint
CREATE INDEX "athlete_school_calendars_org_idx" ON "athlete_school_calendars" USING btree ("org_id","school_calendar_id");--> statement-breakpoint
CREATE INDEX "athlete_school_periods_athlete_idx" ON "athlete_school_periods" USING btree ("org_id","athlete_id","start_date");--> statement-breakpoint
CREATE UNIQUE INDEX "school_periods_feed_uid_uq" ON "school_calendar_periods" USING btree ("school_calendar_id","feed_uid");--> statement-breakpoint
CREATE INDEX "school_periods_calendar_idx" ON "school_calendar_periods" USING btree ("org_id","school_calendar_id","start_date");--> statement-breakpoint
CREATE INDEX "school_periods_dates_idx" ON "school_calendar_periods" USING btree ("org_id","start_date","end_date");--> statement-breakpoint
CREATE UNIQUE INDEX "school_calendars_name_uq" ON "school_calendars" USING btree ("org_id",lower("name"),"school_year");--> statement-breakpoint
CREATE INDEX "school_calendars_org_idx" ON "school_calendars" USING btree ("org_id","archived_at");--> statement-breakpoint
ALTER TABLE "school_calendars" ADD CONSTRAINT "school_calendars_kind_ck" CHECK ("kind" IN ('k12','college','other'));--> statement-breakpoint
ALTER TABLE "school_calendars" ADD CONSTRAINT "school_calendars_text_ck" CHECK (char_length(btrim("name")) BETWEEN 1 AND 80 AND char_length(btrim("school_year")) BETWEEN 1 AND 20);--> statement-breakpoint
ALTER TABLE "school_calendars" ADD CONSTRAINT "school_calendars_feed_ck" CHECK (("feed_url_enc" IS NULL AND "feed_host" IS NULL AND "feed_tail" IS NULL) OR ("feed_url_enc" IS NOT NULL AND "feed_host" IS NOT NULL AND "feed_tail" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "school_calendars" ADD CONSTRAINT "school_calendars_status_ck" CHECK ("last_refresh_status" IS NULL OR "last_refresh_status" IN ('ok','failed'));--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_periods_type_ck" CHECK ("type" IN ('break','no_school','early_release','other'));--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_periods_origin_ck" CHECK (("origin" = 'manual' AND "feed_uid" IS NULL) OR ("origin" = 'feed' AND "feed_uid" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_periods_dates_ck" CHECK ("end_date" >= "start_date" AND "end_date" - "start_date" <= 120);--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_periods_label_ck" CHECK (char_length(btrim("label")) BETWEEN 1 AND 80);--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_periods_confirmed_ck" CHECK (("confirmed_by" IS NULL) = ("confirmed_at" IS NULL));--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_periods_manual_actor_ck" CHECK ("origin" <> 'manual' OR "confirmed_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "school_calendar_periods" ADD CONSTRAINT "school_periods_one_state_ck" CHECK ("confirmed_at" IS NULL OR "dismissed_at" IS NULL);--> statement-breakpoint
ALTER TABLE "athlete_school_periods" ADD CONSTRAINT "athlete_school_periods_type_ck" CHECK ("type" IN ('break','no_school','early_release','other'));--> statement-breakpoint
ALTER TABLE "athlete_school_periods" ADD CONSTRAINT "athlete_school_periods_dates_ck" CHECK ("end_date" >= "start_date" AND "end_date" - "start_date" <= 120);--> statement-breakpoint
ALTER TABLE "athlete_school_periods" ADD CONSTRAINT "athlete_school_periods_text_ck" CHECK (char_length(btrim("label")) BETWEEN 1 AND 80 AND char_length(btrim("school_name")) BETWEEN 1 AND 80);
