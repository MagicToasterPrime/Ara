#!/usr/bin/env tsx
/**
 * ARA CLI — Génération de Nuit / Batch Azure AI Foundry (gpt-6-luna)
 * Usage :
 *   npx tsx scripts/night-batch.ts audit [--ue=UE_ID] [--docs=doc1,doc2]
 *   npx tsx scripts/night-batch.ts run --mode=standard --docs=doc1,doc2
 *   npx tsx scripts/night-batch.ts run --mode=batch [--ue=UE_ID | --all]
 *   npx tsx scripts/night-batch.ts poll
 *   npx tsx scripts/night-batch.ts resume <runId>
 */
import {
  resumeNightBatchRun,
  runLocalPdfAudit,
  startAzureNightRun,
  tickActiveAzureBatchRuns,
  type NightAuditScope,
} from "../src/lib/azure-night-pipeline";
import { prisma } from "../src/lib/prisma";

function parseArgValue(prefix: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : undefined;
}

async function main() {
  const cmd = (process.argv[2] || "audit").toLowerCase();
  const ueId = parseArgValue("--ue=");
  const docsArg = parseArgValue("--docs=");
  const modeArg = (parseArgValue("--mode=") || "standard").toUpperCase();
  const allFlag = process.argv.includes("--all");
  const forceFlag = process.argv.includes("--force");

  const documentIds = docsArg
    ? docsArg.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;

  const scope: NightAuditScope =
    documentIds && documentIds.length > 0
      ? "SAMPLE_DOCS"
      : ueId
      ? "SINGLE_UE"
      : allFlag
      ? "ALL_UNPROCESSED"
      : "SAMPLE_DOCS";

  if (cmd === "audit") {
    const report = await runLocalPdfAudit({
      scope,
      ueId,
      documentIds,
      forceReprocess: forceFlag,
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "run") {
    const mode = modeArg === "BATCH" ? "BATCH" : "STANDARD";
    const res = await startAzureNightRun({
      mode,
      scope,
      ueId,
      documentIds,
      forceReprocess: forceFlag,
    });
    console.log("[ARA Night Batch]", res);
    if (mode === "STANDARD" && !res.skipped) {
      // Wait cleanly until background standard runner completes
      await new Promise((r) => setTimeout(r, 1500));
      while (true) {
        const rows = await prisma.$queryRaw<Array<{ status: string; completedDocs: number; totalDocs: number; actualCostUsd: number }>>`
          SELECT "status", "completedDocs", "totalDocs", "actualCostUsd"
          FROM "NightBatchRun" WHERE "id" = ${res.runId} LIMIT 1
        `;
        const row = rows[0];
        if (!row) break;
        console.log(
          `[Progress] ${row.completedDocs}/${row.totalDocs} (${row.status}) · $${Number(row.actualCostUsd || 0).toFixed(4)}`
        );
        if (["COMPLETED", "PARTIAL_ERROR", "CANCELLED"].includes(row.status)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    return;
  }

  if (cmd === "poll") {
    const count = await tickActiveAzureBatchRuns();
    console.log(`[ARA Night Batch] Lots avancés : ${count}`);
    return;
  }

  if (cmd === "resume") {
    const runId = process.argv[3];
    if (!runId) {
      throw new Error("Usage: npx tsx scripts/night-batch.ts resume <runId>");
    }
    const msg = await resumeNightBatchRun(runId);
    console.log("[ARA Night Batch]", msg);
    return;
  }

  throw new Error(`Commande inconnue: ${cmd}`);
}

main()
  .catch((err) => {
    console.error("[NightBatch CLI Error]", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => null);
  });
