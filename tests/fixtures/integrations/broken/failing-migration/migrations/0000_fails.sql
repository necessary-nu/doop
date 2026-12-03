CREATE TABLE "failing_migration_items" (
	"id" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
INSERT INTO "failing_migration_missing" ("id") VALUES ('never');
