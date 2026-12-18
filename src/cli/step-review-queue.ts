import { getReviewQueue } from "../core/index.js";
import { getLobsterArgs, readStdinJson } from "./common.js";

const prev = (await readStdinJson<{ batchDir?: string }>()) ?? {};
const args = getLobsterArgs();
const batchDir = prev.batchDir ?? args.batchDir ?? "./runs/batch-1";

const queue = getReviewQueue(batchDir);

console.log(
  JSON.stringify({
    batchId: queue.batchId,
    batchDir,
    prompt:
      queue.pendingHighPriority > 0
        ? `Teacher review required: ${queue.pendingHighPriority} high-priority flag(s) and ${queue.pendingFlags} total flag(s) pending. Resolve via exam_review_queue (or review-cli.js), then resume with --approve yes.`
        : `No high-priority flags pending (${queue.totalFlags} total flag(s)). Approve to export final report.`,
    totalFlags: queue.totalFlags,
    pendingFlags: queue.pendingFlags,
    pendingHighPriority: queue.pendingHighPriority,
    items: queue.flags.map((f) => ({
      flagId: f.flagId,
      priority: f.priority,
      initialMark: f.initialMark,
      secondPassMark: f.secondPassMark,
      maxMarks: f.maxMarks,
      initialConfidence: f.initialConfidence,
      agreement: f.agreement,
      reasons: f.reasons,
      initialEvidence: f.initialEvidence,
      secondPassEvidence: f.secondPassEvidence,
      status: f.status,
    })),
  }),
);
