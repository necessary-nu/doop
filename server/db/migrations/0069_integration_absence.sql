CREATE TABLE "integration_missed_deletions" (
	"seq" serial PRIMARY KEY NOT NULL,
	"package_id" text NOT NULL,
	"kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_packages" (
	"id" text PRIMARY KEY NOT NULL,
	"on_user_deleted" boolean NOT NULL,
	"on_canvas_deleted" boolean NOT NULL,
	"sealed_columns" boolean NOT NULL,
	"reseal_pending" boolean DEFAULT false NOT NULL,
	"first_loaded_at" bigint NOT NULL,
	"last_loaded_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "integration_missed_deletions_package_idx" ON "integration_missed_deletions" USING btree ("package_id","seq");