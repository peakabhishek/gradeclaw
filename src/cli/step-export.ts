import { appendAuditLog, approveBatch, exportBatchReport, getAuditLogPath } from "../core/index.js";
import { getLobsterArgs, readStdinJson } from "./common.js";

// Only record Lobster's teacher approval when invoked with --from-lobster-approval
// (passed exclusively by the export step in pipelines/grade-batch.lobster under
// condition: $review.approved). Direct shell invocation without that flag will NOT
// approve the batch and will be refused by exportBatchReport unless already approved.
const fromLobsterApproval = process.argv.includes("--from-lobster-approval");
const prev = (await readStdinJson<{ batchDir?: string }>()) ?? {};
const args = getLobsterArgs();
const batchDir = prev.batchDir ?? args.batchDir ?? "./runs/batch-1";

if (fromLobsterApproval) {
  try {
    approveBatch({ batchDir, via: "lobster_resume", approvedBy: "teacher (Lobster --approve yes)" });
  } catch (err) {
    appendAuditLog(getAuditLogPath(batchDir), {
      event: "exam_export_blocked",
      stage: "lobster_resume",
      reason: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

const artifacts = exportBatchReport({ batchDir });
console.log(JSON.stringify(artifacts));
