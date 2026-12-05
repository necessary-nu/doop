CREATE TABLE "slow_migration__items" (
	"id" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
SELECT pg_sleep(1);
