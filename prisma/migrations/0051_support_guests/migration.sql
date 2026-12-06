-- A guest writes to support without an account.
ALTER TABLE "support_tickets" ALTER COLUMN "requester_id" DROP NOT NULL;
ALTER TABLE "support_tickets"
  ADD COLUMN "guest_name" VARCHAR(80),
  ADD COLUMN "guest_age" SMALLINT,
  ADD COLUMN "guest_phone" VARCHAR(20),
  ADD COLUMN "guest_key_hash" VARCHAR(64);

-- Every conversation belongs to exactly one of: an account, or a guest's key.
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_requester_or_guest"
  CHECK (("requester_id" IS NOT NULL) <> ("guest_key_hash" IS NOT NULL));

CREATE INDEX "support_tickets_guest_key_hash_last_message_at_idx" ON "support_tickets"("guest_key_hash", "last_message_at");

-- CreateTable
CREATE TABLE "support_guest_devices" (
    "id" VARCHAR(32) NOT NULL,
    "guest_key_hash" VARCHAR(64) NOT NULL,
    "push_token" TEXT NOT NULL,
    "platform" "PushPlatform" NOT NULL,
    "web_p256dh" TEXT,
    "web_auth" TEXT,
    "last_seen_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_guest_devices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "support_guest_devices_push_token_key" ON "support_guest_devices"("push_token");
CREATE INDEX "support_guest_devices_guest_key_hash_idx" ON "support_guest_devices"("guest_key_hash");
