CREATE TABLE "failing_migration__items" (
	"id" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
INSERT INTO "failing_migration__missing" ("id") VALUES ('never');
