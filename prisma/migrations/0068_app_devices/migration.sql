-- CreateTable
CREATE TABLE "app_devices" (
    "id" VARCHAR(32) NOT NULL,
    "push_token" TEXT NOT NULL,
    "platform" "PushPlatform" NOT NULL,
    "app_version" VARCHAR(20),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_devices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "app_devices_push_token_key" ON "app_devices"("push_token");

