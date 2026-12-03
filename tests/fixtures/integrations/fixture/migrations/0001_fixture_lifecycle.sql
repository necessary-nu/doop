CREATE TABLE "fixture_secrets" (
	"user_id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fixture_notes" (
	"canvas_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fixture_hook_calls" (
	"seq" serial PRIMARY KEY NOT NULL,
	"hook" text NOT NULL,
	"subject" text NOT NULL,
	"canvases" jsonb
);
