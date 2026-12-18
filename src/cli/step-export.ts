import { appendAuditLog, approveBatch, exportBatchReport, getAuditLogPath } from "../core/index.js";
import { getLobsterArgs, readStdinJson } from "./common.js";

// Reached only when the Lobster review checkpoint was resumed with approval
// (condition: $review.approved). Record that explicit teacher approval, then export.
// approveBatch refuses if crosscheck is not done or high-priority flags are still
// pending; exportBatchReport independently requires crosscheckDone + teacherApproved
// + no pending high-priority flags. There is no bypass.
const prev = (await readStdinJson<{ batchDir?: string }>()) ?? {};
const args = getLobsterArgs();
const batchDir = prev.batchDir ?? args.batchDir ?? "./runs/batch-1";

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
const artifacts = exportBatchReport({ batchDir });
console.log(JSON.stringify(artifacts));
