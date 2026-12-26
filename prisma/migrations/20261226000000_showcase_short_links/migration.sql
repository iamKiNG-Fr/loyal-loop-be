ALTER TYPE "ShortLinkKind" ADD VALUE 'SHOWCASE';
ALTER TABLE "short_links" ADD COLUMN "showcaseId" TEXT;
CREATE INDEX "short_links_showcaseId_idx" ON "short_links"("showcaseId");
ALTER TABLE "short_links" ADD CONSTRAINT "short_links_showcaseId_fkey"
  FOREIGN KEY ("showcaseId") REFERENCES "showcases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
