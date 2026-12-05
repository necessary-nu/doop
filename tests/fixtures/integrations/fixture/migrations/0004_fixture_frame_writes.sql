CREATE TABLE "fixture__frame_writes" (
	"frame_id" text NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "fixture__frame_writes_pk" PRIMARY KEY("frame_id","updated_at")
);
