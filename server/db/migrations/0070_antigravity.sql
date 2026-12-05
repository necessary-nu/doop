CREATE TABLE "acp_connections" (
	"runtime" text NOT NULL,
	"owner_id" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"generation" text NOT NULL,
	"host_binding" text NOT NULL,
	"model" text,
	"effort" text,
	"allowed_models" jsonb,
	"max_effort" text,
	"pending_delete" boolean DEFAULT false NOT NULL,
	"catalog" jsonb NOT NULL,
	"checked_at" bigint NOT NULL,
	"updated_by" text,
	CONSTRAINT "acp_connections_runtime_owner_id_pk" PRIMARY KEY("runtime","owner_id")
);
