-- Web Push: a browser subscribes with an endpoint (kept in push_token) and two keys that encrypt each message.
ALTER TYPE "PushPlatform" ADD VALUE 'WEB';
ALTER TABLE "push_devices" ADD COLUMN "web_p256dh" TEXT;
ALTER TABLE "push_devices" ADD COLUMN "web_auth" TEXT;
