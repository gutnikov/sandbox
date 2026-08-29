ALTER TYPE "public"."step_state" ADD VALUE 'awaiting_choice' BEFORE 'succeeded';--> statement-breakpoint
CREATE TABLE "sandbox_selections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sandbox_id" uuid NOT NULL,
	"provider" "provider" NOT NULL,
	"target_id" text NOT NULL,
	"target_label" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provisioning_steps" ADD COLUMN "choice_prompt" text;--> statement-breakpoint
ALTER TABLE "sandbox_selections" ADD CONSTRAINT "sandbox_selections_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_selections_sandbox_provider_key" ON "sandbox_selections" USING btree ("sandbox_id","provider");