CREATE TABLE "close_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"mode" text DEFAULT 'approve' NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	"totals" jsonb,
	"counted" jsonb,
	"csv_attachment_id" uuid,
	"email_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "close_periods_status" CHECK ("close_periods"."status" in ('open','in_review','closed')),
	CONSTRAINT "close_periods_mode" CHECK ("close_periods"."mode" in ('approve','auto')),
	CONSTRAINT "close_periods_range" CHECK ("close_periods"."from_date" <= "close_periods"."to_date"),
	CONSTRAINT "close_periods_closed" CHECK (("close_periods"."status" = 'closed') = ("close_periods"."closed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "inbound_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"message_id" text,
	"forwarded_by" text,
	"original_from" text,
	"subject" text DEFAULT '' NOT NULL,
	"sent_at" timestamp with time zone,
	"body_text" text DEFAULT '' NOT NULL,
	"attachment_id" uuid,
	"sender_check" text NOT NULL,
	"sender_note" text,
	"status" text DEFAULT 'received' NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbound_emails_status" CHECK ("inbound_emails"."status" in ('received','read','ignored','failed')),
	CONSTRAINT "inbound_emails_sender_check" CHECK ("inbound_emails"."sender_check" in ('verified','unverified'))
);
--> statement-breakpoint
CREATE TABLE "payment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"inbound_email_id" uuid NOT NULL,
	"notice_id" uuid,
	"source" text NOT NULL,
	"event" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"payer_name" text,
	"reference" text,
	"occurred_on" date NOT NULL,
	"read_by" text NOT NULL,
	"confidence" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_events_source" CHECK ("payment_events"."source" in ('billcom','bank','stripe','paypal','other')),
	CONSTRAINT "payment_events_event" CHECK ("payment_events"."event" in ('initiated','received','failed','refunded')),
	CONSTRAINT "payment_events_read_by" CHECK ("payment_events"."read_by" in ('rules','model')),
	CONSTRAINT "payment_events_amount" CHECK ("payment_events"."amount" > 0),
	CONSTRAINT "payment_events_confidence" CHECK ("payment_events"."confidence" between 0 and 100)
);
--> statement-breakpoint
CREATE TABLE "payment_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"customer_id" uuid,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"home_amount" bigint,
	"payer_name" text,
	"reference" text,
	"received_on" date NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"match_status" text DEFAULT 'unmatched' NOT NULL,
	"receipt_id" uuid,
	"proposal_id" uuid,
	"best_guesses" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_notices_status" CHECK ("payment_notices"."status" in ('pending','received','reversed')),
	CONSTRAINT "payment_notices_match" CHECK ("payment_notices"."match_status" in ('unmatched','proposed','matched','dismissed')),
	CONSTRAINT "payment_notices_amount" CHECK ("payment_notices"."amount" > 0 and ("payment_notices"."home_amount" is null or "payment_notices"."home_amount" > 0))
);
--> statement-breakpoint
ALTER TABLE "businesses" ADD COLUMN "inbound_token" text;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "payer_names" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_emails" ADD COLUMN "attachment_key" text;--> statement-breakpoint
ALTER TABLE "outbox_emails" ADD COLUMN "attachment_name" text;--> statement-breakpoint
ALTER TABLE "outbox_emails" ADD COLUMN "attachment_mime" text;--> statement-breakpoint
ALTER TABLE "close_periods" ADD CONSTRAINT "close_periods_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "close_periods" ADD CONSTRAINT "close_periods_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "close_periods" ADD CONSTRAINT "close_periods_csv_attachment_id_attachments_id_fk" FOREIGN KEY ("csv_attachment_id") REFERENCES "public"."attachments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "close_periods" ADD CONSTRAINT "close_periods_email_id_outbox_emails_id_fk" FOREIGN KEY ("email_id") REFERENCES "public"."outbox_emails"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_emails" ADD CONSTRAINT "inbound_emails_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_emails" ADD CONSTRAINT "inbound_emails_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_inbound_email_id_inbound_emails_id_fk" FOREIGN KEY ("inbound_email_id") REFERENCES "public"."inbound_emails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_notice_id_payment_notices_id_fk" FOREIGN KEY ("notice_id") REFERENCES "public"."payment_notices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_notices" ADD CONSTRAINT "payment_notices_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_notices" ADD CONSTRAINT "payment_notices_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_notices" ADD CONSTRAINT "payment_notices_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."receipts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_notices" ADD CONSTRAINT "payment_notices_proposal_id_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "close_periods_month" ON "close_periods" USING btree ("business_id","from_date");--> statement-breakpoint
CREATE INDEX "inbound_emails_business" ON "inbound_emails" USING btree ("business_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_emails_message" ON "inbound_emails" USING btree ("business_id","message_id") WHERE "inbound_emails"."message_id" is not null;--> statement-breakpoint
CREATE INDEX "payment_events_business" ON "payment_events" USING btree ("business_id","occurred_on");--> statement-breakpoint
CREATE INDEX "payment_events_notice" ON "payment_events" USING btree ("notice_id");--> statement-breakpoint
CREATE INDEX "payment_notices_business" ON "payment_notices" USING btree ("business_id","received_on");--> statement-breakpoint
ALTER TABLE "businesses" ADD CONSTRAINT "businesses_inbound_token_unique" UNIQUE("inbound_token");--> statement-breakpoint

-- A closed month's pack never changes and is never deleted (except with its business). Later
-- changes to the books show in the next month's pack instead.
CREATE OR REPLACE FUNCTION be_close_period_final() RETURNS trigger AS $$
BEGIN
  IF current_setting('be.purge', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'The close for % to % is closed and can''t change', OLD.from_date, OLD.to_date;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER close_periods_final BEFORE UPDATE OR DELETE ON close_periods
  FOR EACH ROW EXECUTE FUNCTION be_close_period_final();
