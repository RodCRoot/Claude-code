CREATE TABLE "phone_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"call_sid" text NOT NULL,
	"from_number" text,
	"from_key" text,
	"to_number" text,
	"matched_person_id" uuid,
	"matched_lead_id" uuid,
	"match_note" text,
	"outcome" text DEFAULT 'ringing' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"forwarded_to" text,
	"dial_status" text,
	"recording_sid" text,
	"recording_url" text,
	"recording_duration_seconds" integer,
	"transcript" text,
	"text_back_status" text,
	"text_back_reason" text,
	"text_back_delivery_id" uuid,
	"text_back_at" timestamp with time zone,
	"text_back_until" timestamp with time zone,
	"thread_id" uuid,
	"task_id" uuid,
	"handled_by_user_id" uuid,
	"handled_at" timestamp with time zone,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "message_deliveries" ADD COLUMN "basis" text;--> statement-breakpoint
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_matched_person_id_people_id_fk" FOREIGN KEY ("matched_person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_matched_lead_id_leads_id_fk" FOREIGN KEY ("matched_lead_id") REFERENCES "public"."leads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_text_back_delivery_id_message_deliveries_id_fk" FOREIGN KEY ("text_back_delivery_id") REFERENCES "public"."message_deliveries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_handled_by_user_id_users_id_fk" FOREIGN KEY ("handled_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "phone_calls_sid_uq" ON "phone_calls" USING btree ("org_id","call_sid");--> statement-breakpoint
CREATE INDEX "phone_calls_org_started_idx" ON "phone_calls" USING btree ("org_id","started_at");--> statement-breakpoint
CREATE INDEX "phone_calls_org_from_idx" ON "phone_calls" USING btree ("org_id","from_key");
--> statement-breakpoint
-- Hand-written (Drizzle's schema DSL cannot express exclusion constraints; btree_gist is installed by 0001).
-- At most one missed-call text per number per window: the [text_back_at, text_back_until) ranges of
-- one number in one org may not overlap.
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_one_text_back_per_window"
  EXCLUDE USING gist (
    "org_id" WITH =,
    "from_key" WITH =,
    tstzrange("text_back_at", "text_back_until", '[)') WITH &&
  ) WHERE ("text_back_at" IS NOT NULL AND "text_back_until" IS NOT NULL AND "from_key" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_text_back_order" CHECK ("text_back_until" IS NULL OR "text_back_at" IS NULL OR "text_back_until" > "text_back_at");