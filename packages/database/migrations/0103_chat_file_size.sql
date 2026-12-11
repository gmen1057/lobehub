-- The conversion rewrites both tables. Fail fast on busy relations and retry off peak.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "global_files" ALTER COLUMN "size" TYPE bigint;
--> statement-breakpoint
ALTER TABLE "files" ALTER COLUMN "size" TYPE bigint;
