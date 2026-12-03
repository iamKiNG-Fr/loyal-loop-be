ALTER TYPE "MediaPurpose" ADD VALUE 'FEEDBACK_IMAGE';
ALTER TABLE "media_assets" ADD COLUMN "supportRequestId" TEXT;
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_supportRequestId_fkey"
    FOREIGN KEY ("supportRequestId") REFERENCES "support_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "media_assets_supportRequestId_idx" ON "media_assets"("supportRequestId");
