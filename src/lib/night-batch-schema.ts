import { prisma } from "@/lib/prisma";

let nightBatchSchemaEnsured = false;

/**
 * Ensures runtime tables for Night Batch, Course Visual Assets & Occlusion Schemas exist.
 * Strictly 1 SQL command per $executeRawUnsafe call (PostgreSQL 42601 rule).
 */
export async function ensureNightBatchSchema(): Promise<void> {
  if (nightBatchSchemaEnsured) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "CourseVisualAsset" (
        "id" TEXT NOT NULL,
        "documentId" TEXT NOT NULL,
        "pageNumber" INTEGER NOT NULL,
        "fileName" TEXT NOT NULL,
        "imageUrl" TEXT NOT NULL,
        "mimeType" TEXT NOT NULL DEFAULT 'image/webp',
        "width" INTEGER NOT NULL,
        "height" INTEGER NOT NULL,
        "byteSize" INTEGER NOT NULL,
        "md5Hash" TEXT NOT NULL,
        "dHash64" TEXT NOT NULL,
        "assetType" TEXT NOT NULL DEFAULT 'unqualified',
        "caption" TEXT NOT NULL DEFAULT '',
        "isOcclusionCandidate" BOOLEAN NOT NULL DEFAULT false,
        "rawTextBoxesJson" TEXT NOT NULL DEFAULT '[]',
        "qualifiedByModel" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "CourseVisualAsset_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "CourseVisualAsset_documentId_pageNumber_idx"
      ON "CourseVisualAsset"("documentId", "pageNumber");
    `);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "CourseOcclusionSchema" (
        "id" TEXT NOT NULL,
        "documentId" TEXT NOT NULL,
        "ueId" TEXT,
        "assetId" TEXT NOT NULL,
        "pageNumber" INTEGER NOT NULL,
        "title" TEXT NOT NULL,
        "imageUrl" TEXT NOT NULL,
        "masksJson" TEXT NOT NULL,
        "globalExplanation" TEXT NOT NULL DEFAULT '',
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "CourseOcclusionSchema_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "CourseOcclusionSchema_documentId_idx"
      ON "CourseOcclusionSchema"("documentId");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "CourseOcclusionSchema_ueId_idx"
      ON "CourseOcclusionSchema"("ueId");
    `);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "NightBatchRun" (
        "id" TEXT NOT NULL,
        "provider" TEXT NOT NULL,
        "scope" TEXT NOT NULL,
        "targetUeId" TEXT,
        "targetDocIdsJson" TEXT NOT NULL DEFAULT '[]',
        "status" TEXT NOT NULL DEFAULT 'RUNNING',
        "azureBatchesJson" TEXT NOT NULL DEFAULT '[]',
        "fallbackStandardOnBatchError" BOOLEAN NOT NULL DEFAULT true,
        "totalDocs" INTEGER NOT NULL DEFAULT 0,
        "completedDocs" INTEGER NOT NULL DEFAULT 0,
        "skippedDocs" INTEGER NOT NULL DEFAULT 0,
        "failedDocs" INTEGER NOT NULL DEFAULT 0,
        "promptTokens" INTEGER NOT NULL DEFAULT 0,
        "cachedTokens" INTEGER NOT NULL DEFAULT 0,
        "completionTokens" INTEGER NOT NULL DEFAULT 0,
        "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
        "actualCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
        "errorSummary" TEXT,
        "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "completedAt" TIMESTAMP(3),
        CONSTRAINT "NightBatchRun_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "NightBatchRun_status_startedAt_idx"
      ON "NightBatchRun"("status", "startedAt");
    `);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "NightDocumentJob" (
        "id" TEXT NOT NULL,
        "runId" TEXT NOT NULL,
        "documentId" TEXT NOT NULL,
        "fileSha256" TEXT NOT NULL,
        "pipelineVersion" TEXT NOT NULL DEFAULT 'LUNA_V1',
        "mode" TEXT NOT NULL,
        "stage" TEXT NOT NULL DEFAULT 'PENDING',
        "checkpointJson" TEXT NOT NULL DEFAULT '{}',
        "promptTokens" INTEGER NOT NULL DEFAULT 0,
        "cachedTokens" INTEGER NOT NULL DEFAULT 0,
        "completionTokens" INTEGER NOT NULL DEFAULT 0,
        "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
        "lastError" TEXT,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "NightDocumentJob_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "NightDocumentJob_runId_idx"
      ON "NightDocumentJob"("runId");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "NightDocumentJob_documentId_fileSha256_pipelineVersion_idx"
      ON "NightDocumentJob"("documentId", "fileSha256", "pipelineVersion");
    `);

    nightBatchSchemaEnsured = true;
  } catch (err) {
    console.warn("[NightBatchSchema] Check warning:", err);
  }
}
