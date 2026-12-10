CREATE TYPE "access_token_scope" AS ENUM('read', 'write');--> statement-breakpoint
CREATE TABLE "access_token_audits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"success" boolean NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "access_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scope" "access_token_scope" DEFAULT 'read' NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"budget_window_at" timestamp with time zone,
	"budget_used" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "access_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "import_batches" (
	"user_id" uuid NOT NULL,
	"batch_id" text NOT NULL,
	"content_hash" text NOT NULL,
	"report" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_batches_user_id_batch_id_pk" PRIMARY KEY("user_id","batch_id")
);
--> statement-breakpoint
CREATE TABLE "import_records" (
	"user_id" uuid NOT NULL,
	"source_id" text NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"content_hash" text NOT NULL,
	"target_id" text NOT NULL,
	CONSTRAINT "import_records_user_id_source_id_kind_external_id_pk" PRIMARY KEY("user_id","source_id","kind","external_id")
);
--> statement-breakpoint
CREATE TABLE "mcp_write_requests" (
	"token_id" uuid NOT NULL,
	"request_id" varchar(128) NOT NULL,
	"operation" varchar(64) NOT NULL,
	"fingerprint" char(64) NOT NULL,
	"result" jsonb,
	CONSTRAINT "mcp_write_requests_token_id_request_id_pk" PRIMARY KEY("token_id","request_id")
);
--> statement-breakpoint
CREATE TABLE "recurring_plan_runs" (
	"plan_id" uuid NOT NULL,
	"period_key" text NOT NULL,
	CONSTRAINT "recurring_plan_runs_plan_id_period_key_pk" PRIMARY KEY("plan_id","period_key")
);
--> statement-breakpoint
CREATE TABLE "recurring_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"fund_code" text NOT NULL,
	"amount" numeric(24, 2) NOT NULL,
	"frequency" text NOT NULL,
	"frequency_day" integer,
	"active" boolean NOT NULL,
	"start_date" date NOT NULL,
	"fee_rate" numeric(9, 6) NOT NULL,
	"cursor_date" date,
	"retry_after" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recurring_plans_frequency_day_check" CHECK (("recurring_plans"."frequency" = 'daily' AND "recurring_plans"."frequency_day" IS NULL)
        OR ("recurring_plans"."frequency" = 'weekly' AND "recurring_plans"."frequency_day" IS NOT NULL AND "recurring_plans"."frequency_day" BETWEEN 1 AND 7)
        OR ("recurring_plans"."frequency" = 'monthly' AND "recurring_plans"."frequency_day" IS NOT NULL AND "recurring_plans"."frequency_day" BETWEEN 1 AND 31)),
	CONSTRAINT "recurring_plans_amount_check" CHECK ("recurring_plans"."amount" > 0),
	CONSTRAINT "recurring_plans_fee_rate_check" CHECK ("recurring_plans"."fee_rate" BETWEEN 0 AND 1)
);
--> statement-breakpoint
ALTER TABLE "trades" ADD COLUMN "source_kind" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "trades" ADD COLUMN "source_id" uuid;--> statement-breakpoint
ALTER TABLE "trades" ADD COLUMN "source_name" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "delete_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "watchlist_items" ADD COLUMN "asset_kind" text DEFAULT 'fund' NOT NULL;--> statement-breakpoint
ALTER TABLE "watchlist_items" ADD COLUMN "anchor_price" numeric(24, 4);--> statement-breakpoint
ALTER TABLE "watchlist_items" ADD COLUMN "anchor_at" text;--> statement-breakpoint
ALTER TABLE "access_token_audits" ADD CONSTRAINT "access_token_audits_token_id_access_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "access_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_tokens" ADD CONSTRAINT "access_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_records" ADD CONSTRAINT "import_records_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_write_requests" ADD CONSTRAINT "mcp_write_requests_token_id_access_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "access_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_plan_runs" ADD CONSTRAINT "recurring_plan_runs_plan_id_recurring_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "recurring_plans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_plans" ADD CONSTRAINT "recurring_plans_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recurring_plans" ADD CONSTRAINT "recurring_plans_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_token_audits_token_id_idx" ON "access_token_audits" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "access_token_audits_occurred_at_idx" ON "access_token_audits" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "access_tokens_user_id_idx" ON "access_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "recurring_plans_user_idx" ON "recurring_plans" USING btree ("user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "recurring_plans_channel_idx" ON "recurring_plans" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "recurring_plans_due_idx" ON "recurring_plans" USING btree ("cursor_date","id") WHERE "recurring_plans"."active";--> statement-breakpoint
CREATE INDEX "users_delete_after_idx" ON "users" USING btree ("delete_after","id") WHERE "users"."delete_after" IS NOT NULL;