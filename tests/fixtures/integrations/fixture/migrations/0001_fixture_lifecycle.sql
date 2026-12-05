CREATE TABLE "fixture__secrets" (
	"user_id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fixture__notes" (
	"canvas_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fixture__hook_calls" (
	"seq" serial PRIMARY KEY NOT NULL,
	"hook" text NOT NULL,
	"subject" text NOT NULL,
	"canvases" jsonb
);
