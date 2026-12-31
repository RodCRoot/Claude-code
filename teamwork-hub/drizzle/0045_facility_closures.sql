CREATE TABLE "facility_closures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"location_id" uuid,
	"reason" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reopened_at" timestamp with time zone,
	"reopened_by" uuid,
	CONSTRAINT "facility_closures_span" CHECK ("facility_closures"."ends_at" > "facility_closures"."starts_at")
);
--> statement-breakpoint
ALTER TABLE "schedule_sessions" ADD COLUMN "closure_id" uuid;--> statement-breakpoint
ALTER TABLE "schedule_sessions" ADD COLUMN "reopened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "facility_closures" ADD CONSTRAINT "facility_closures_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_closures" ADD CONSTRAINT "facility_closures_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_closures" ADD CONSTRAINT "facility_closures_reopened_by_users_id_fk" FOREIGN KEY ("reopened_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "facility_closures_org_idx" ON "facility_closures" USING btree ("org_id","starts_at");--> statement-breakpoint
ALTER TABLE "schedule_sessions" ADD CONSTRAINT "schedule_sessions_closure_id_facility_closures_id_fk" FOREIGN KEY ("closure_id") REFERENCES "public"."facility_closures"("id") ON DELETE no action ON UPDATE no action;