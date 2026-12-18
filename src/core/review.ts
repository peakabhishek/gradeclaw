import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { appendAuditLog, assertPathAllowed, getAuditLogPath } from "./guardrails.js";
import { loadBatchState, saveBatchState } from "./grade.js";
import { saveCalibrationRule } from "./memory.js";
import type { CalibrationRule, CrosscheckFlag, TeacherBatchApproval } from "./types.js";

export class BatchApprovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BatchApprovalError";
  }
}

export interface ReviewQueueSummary {
  batchId: string;
  totalFlags: number;
  pendingFlags: number;
  pendingHighPriority: number;
  crosscheckDone: boolean;
  teacherApproved: boolean;
  flags: CrosscheckFlag[];
}

export interface ApplyDecisionInput {
  batchDir: string;
  flagId: string;
  action: "approve" | "adjust_marks" | "add_note";
  finalMark?: number;
  note?: string;
  calibrationRule?: string;
  calibrationScope?: string;
  decidedBy?: string;
  date?: string;
}

export function getReviewQueue(batchDir: string): ReviewQueueSummary {
  const resolved = resolve(batchDir);
  assertPathAllowed(resolved);
  const state = loadBatchState(resolved);
  const flags = state.crosscheck?.flags ?? [];
  return {
    batchId: state.manifest.batchId,
    totalFlags: flags.length,
    pendingFlags: flags.filter((f) => f.status === "pending").length,
    pendingHighPriority: flags.filter((f) => f.priority === "high" && f.status === "pending").length,
    crosscheckDone: state.crosscheckDone === true,
    teacherApproved: state.teacherApproved === true,
    flags,
  };
}

export function applyTeacherDecision(input: ApplyDecisionInput): {
  flag: CrosscheckFlag;
  savedCalibration?: {
    rule: CalibrationRule;
    memoryPath: string;
    dailyLogPath: string;
  };
  queue: ReviewQueueSummary;
} {
  const batchDir = resolve(input.batchDir);
  assertPathAllowed(batchDir);

  const state = loadBatchState(batchDir);
  const flags = state.crosscheck?.flags ?? [];
  const flag = flags.find((f) => f.flagId === input.flagId);
  if (!flag) {
    throw new Error(`Flag "${input.flagId}" not found in batch "${state.manifest.batchId}".`);
  }

  let finalMark = flag.initialMark;
  if (input.action === "adjust_marks") {
    if (typeof input.finalMark !== "number" || Number.isNaN(input.finalMark)) {
      throw new Error("finalMark is required when action is 'adjust_marks'.");
    }
    if (input.finalMark < 0 || input.finalMark > flag.maxMarks) {
      throw new Error(
        `finalMark (${input.finalMark}) must be between 0 and ${flag.maxMarks} for ${flag.questionId}.`,
      );
    }
    finalMark = Number(input.finalMark.toFixed(2));
  } else if (typeof input.finalMark === "number") {
    finalMark = Math.max(0, Math.min(flag.maxMarks, Number(input.finalMark.toFixed(2))));
  }

  let savedCalibration:
    | { rule: CalibrationRule; memoryPath: string; dailyLogPath: string }
    | undefined;

  if (input.calibrationRule && input.calibrationRule.trim().length > 0) {
    savedCalibration = saveCalibrationRule(state.manifest.workspaceDir, {
      rule: input.calibrationRule,
      questionScope: input.calibrationScope ?? flag.questionId,
      sourceBatch: state.manifest.batchId,
      date: input.date,
    });
  }

  flag.status = input.action === "adjust_marks" ? "adjusted" : "approved";
  flag.teacherDecision = {
    action: input.action,
    finalMark,
    note: input.note,
    calibrationRule: input.calibrationRule,
    calibrationRuleId: savedCalibration?.rule.id,
    decidedAt: new Date().toISOString(),
    decidedBy: input.decidedBy ?? "teacher",
  };

  // Update the stored script grade mark and recompute total
  const scriptGrade = state.grades[flag.scriptId];
  if (scriptGrade) {
    const q = scriptGrade.questions.find((item) => item.questionId === flag.questionId);
    if (q) {
      q.mark = finalMark;
      if (savedCalibration && !q.appliedCalibrationRules.includes(savedCalibration.rule.id)) {
        q.appliedCalibrationRules.push(savedCalibration.rule.id);
      }
    }
    scriptGrade.computedTotal = Number(
      scriptGrade.questions.reduce((sum, item) => sum + item.mark, 0).toFixed(2),
    );
    writeFileSync(
      join(batchDir, "grades", `${flag.scriptId}.json`),
      JSON.stringify(scriptGrade, null, 2) + "\n",
      "utf8",
    );
  }

  writeFileSync(join(batchDir, "review-queue.json"), JSON.stringify(flags, null, 2) + "\n", "utf8");
  if (state.crosscheck) {
    writeFileSync(
      join(batchDir, "crosscheck.json"),
      JSON.stringify(state.crosscheck, null, 2) + "\n",
      "utf8",
    );
  }
  // Any change to a decision after batch approval requires the teacher to approve the batch again.
  if (state.teacherApproved) {
    state.teacherApproved = false;
    delete state.teacherApproval;
  }
  saveBatchState(batchDir, state);

  appendAuditLog(getAuditLogPath(batchDir), {
    event: "teacher_decision",
    batchId: state.manifest.batchId,
    flagId: flag.flagId,
    action: input.action,
    initialMark: flag.initialMark,
    secondPassMark: flag.secondPassMark,
    finalMark,
    note: input.note,
    calibrationRuleId: savedCalibration?.rule.id,
    calibrationRule: savedCalibration?.rule.rule,
    memoryPath: savedCalibration?.memoryPath,
  });

  return {
    flag,
    savedCalibration,
    queue: getReviewQueue(batchDir),
  };
}

export interface ApproveBatchInput {
  batchDir: string;
  approvedBy?: string;
  note?: string;
  via?: TeacherBatchApproval["via"];
}

/**
 * Explicit teacher approval of the whole batch. Allowed only after crosscheck completed
 * and only when no high-priority flag is still pending. Sets teacherApproved = true.
 */
export function approveBatch(input: ApproveBatchInput): {
  batchId: string;
  teacherApproved: boolean;
  approval: TeacherBatchApproval;
  queue: ReviewQueueSummary;
} {
  const batchDir = resolve(input.batchDir);
  assertPathAllowed(batchDir);
  const state = loadBatchState(batchDir);
  const auditPath = getAuditLogPath(batchDir);

  if (state.crosscheckDone !== true || !state.crosscheck) {
    appendAuditLog(auditPath, {
      event: "teacher_batch_approval_rejected",
      batchId: state.manifest.batchId,
      reason: "crosscheck not completed",
    });
    throw new BatchApprovalError(
      `Cannot approve batch "${state.manifest.batchId}": crosscheck has not completed. Run exam_crosscheck first.`,
    );
  }
  const pendingHigh = state.crosscheck.flags.filter((f) => f.priority === "high" && f.status === "pending");
  if (pendingHigh.length > 0) {
    const ids = pendingHigh.map((f) => f.flagId);
    appendAuditLog(auditPath, {
      event: "teacher_batch_approval_rejected",
      batchId: state.manifest.batchId,
      reason: "high-priority flags pending",
      pendingHighPriorityIds: ids,
    });
    throw new BatchApprovalError(
      `Cannot approve batch "${state.manifest.batchId}": ${ids.length} high-priority flag(s) still pending (${ids.join(", ")}).`,
    );
  }

  const approval: TeacherBatchApproval = {
    approvedAt: new Date().toISOString(),
    approvedBy: input.approvedBy ?? "teacher",
    note: input.note,
    via: input.via ?? "review_cli",
  };
  state.teacherApproved = true;
  state.teacherApproval = approval;
  saveBatchState(batchDir, state);

  appendAuditLog(auditPath, {
    event: "teacher_batch_approved",
    batchId: state.manifest.batchId,
    approvedBy: approval.approvedBy,
    via: approval.via,
    note: approval.note,
  });

  return { batchId: state.manifest.batchId, teacherApproved: true, approval, queue: getReviewQueue(batchDir) };
}
