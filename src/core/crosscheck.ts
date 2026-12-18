import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  appendAuditLog,
  assertPathAllowed,
  getAuditLogPath,
  GuardrailError,
  reserveUsageBudget,
  settleUsageReservation,
} from "./guardrails.js";
import { loadBatchState, saveBatchState } from "./grade.js";
import { loadRubric } from "./ingest.js";
import { loadCalibrationRules } from "./memory.js";
import type { CrosscheckFlag, CrosscheckResult, QuestionGrade, RubricQuestion } from "./types.js";
import type { CrosscheckQuestionInput, VisionGraderAdapter } from "./vision.js";

export interface CrosscheckInput {
  batchDir: string;
  adapter: VisionGraderAdapter;
  confidenceThreshold?: number;
  maxFlagsPerScript?: number;
}

function collectCandidateFlags(
  questions: QuestionGrade[],
  rubricById: Map<string, RubricQuestion>,
  sumMismatch: boolean,
  confidenceThreshold: number,
  maxFlagsPerScript: number,
): CrosscheckQuestionInput[] {
  const candidates: Array<{ score: number; input: CrosscheckQuestionInput }> = [];

  for (const q of questions) {
    const rubricQ = rubricById.get(q.questionId);
    if (!rubricQ) continue;
    const reasons: string[] = [];
    if (q.illegible || q.rubricMatch === "illegible") {
      reasons.push("marked illegible");
    }
    if (q.confidence < confidenceThreshold) {
      reasons.push(`low confidence (${q.confidence.toFixed(2)} < ${confidenceThreshold.toFixed(2)})`);
    }
    if ((q.rubricMatch === "partial" || (q.mark > 0 && q.mark < q.maxMarks)) && q.maxMarks > 1) {
      reasons.push(`borderline partial credit (${q.mark}/${q.maxMarks})`);
    }
    const attemptedZeroShortAnswer =
      rubricQ.type === "Short_Answer" &&
      q.mark === 0 &&
      !/^unanswered$/i.test(q.evidence.trim()) &&
      q.evidence.trim().length > 25;
    if (attemptedZeroShortAnswer) {
      reasons.push("attempted short answer scored 0 (overconfidence check)");
    }
    if (sumMismatch && q.confidence < 0.9) {
      reasons.push("script total sum mismatch");
    }

    if (reasons.length > 0) {
      // Lower score = higher risk (checked first)
      const riskScore =
        (q.illegible ? -2 : 0) +
        (q.confidence < confidenceThreshold ? q.confidence - 1 : q.confidence);
      candidates.push({
        score: riskScore,
        input: { question: rubricQ, initialGrade: q, reasons },
      });
    }
  }

  candidates.sort((a, b) => a.score - b.score);
  return candidates.slice(0, maxFlagsPerScript).map((c) => c.input);
}

export async function runCrosscheck(input: CrosscheckInput): Promise<CrosscheckResult> {
  const batchDir = resolve(input.batchDir);
  try {
    return await runCrosscheckInner(input);
  } catch (err) {
    if (err instanceof GuardrailError) {
      appendAuditLog(getAuditLogPath(batchDir), {
        event: "guardrail_blocked",
        stage: "exam_crosscheck",
        guardrail: err.code,
        reason: err.message,
      });
    }
    throw err;
  }
}

async function runCrosscheckInner(input: CrosscheckInput): Promise<CrosscheckResult> {
  const batchDir = resolve(input.batchDir);
  assertPathAllowed(batchDir);

  const state = loadBatchState(batchDir);
  // Starting a (re-)crosscheck invalidates previous completion and any teacher batch approval.
  state.crosscheckDone = false;
  state.teacherApproved = false;
  delete state.teacherApproval;
  saveBatchState(batchDir, state);

  const rubric = loadRubric(state.manifest.rubricPath);
  const rubricById = new Map(rubric.questions.map((q) => [q.id, q]));
  const calibrationRules = loadCalibrationRules(state.manifest.workspaceDir);
  const confidenceThreshold = input.confidenceThreshold ?? 0.8;
  const maxFlagsPerScript = input.maxFlagsPerScript ?? 8;

  const allFlags: CrosscheckFlag[] = [];
  let modelCalls = 0;
  let estimatedCostUsd = 0;

  for (const scriptEntry of state.manifest.scripts) {
    const grade = state.grades[scriptEntry.scriptId];
    if (!grade) continue;

    const candidates = collectCandidateFlags(
      grade.questions,
      rubricById,
      grade.sumMismatch,
      confidenceThreshold,
      maxFlagsPerScript,
    );

    if (candidates.length === 0) continue;

    for (const page of scriptEntry.pages) assertPathAllowed(page);

    // Pre-call reservation: reserve 1 call + estimated USD BEFORE the second-pass model call.
    const reservation = reserveUsageBudget(state.usage, state.manifest.guardrails, 1);
    saveBatchState(batchDir, state);
    appendAuditLog(getAuditLogPath(batchDir), {
      event: "model_call_reserved",
      stage: "exam_crosscheck",
      batchId: state.manifest.batchId,
      scriptId: scriptEntry.scriptId,
      reservedCostUsd: reservation.reservedCostUsd,
      usage: state.usage,
      limits: state.manifest.guardrails,
    });

    let pass2;
    try {
      pass2 = await input.adapter.crosscheckQuestions({
        scriptId: scriptEntry.scriptId,
        pagePaths: scriptEntry.pages,
        items: candidates,
        calibrationRules,
      });
    } catch (err) {
      settleUsageReservation(state.usage, reservation.reservedCostUsd, 0);
      saveBatchState(batchDir, state);
      throw err;
    }

    modelCalls += 1;
    estimatedCostUsd = Number((estimatedCostUsd + pass2.estimatedCostUsd).toFixed(6));
    settleUsageReservation(state.usage, reservation.reservedCostUsd, pass2.estimatedCostUsd);

    const pass2ById = new Map(pass2.items.map((item) => [item.questionId, item]));

    for (const candidate of candidates) {
      const p2 = pass2ById.get(candidate.question.id);
      const secondMark = p2
        ? Math.max(0, Math.min(candidate.question.maxMarks, Number(p2.mark)))
        : candidate.initialGrade.mark;
      const secondConf = p2
        ? Math.max(0, Math.min(1, Number(p2.confidence)))
        : candidate.initialGrade.confidence;
      const markDelta = Number((secondMark - candidate.initialGrade.mark).toFixed(2));
      const agreement =
        p2?.agreement ??
        (Math.abs(markDelta) > 0.01 ? "disagree" : "agree");

      const isHighPriority =
        candidate.initialGrade.illegible ||
        candidate.initialGrade.confidence < 0.7 ||
        agreement === "disagree" ||
        Math.abs(markDelta) >= 0.5 ||
        grade.sumMismatch;

      allFlags.push({
        flagId: `${scriptEntry.scriptId}:${candidate.question.id}`,
        scriptId: scriptEntry.scriptId,
        questionId: candidate.question.id,
        questionNumber: candidate.question.number,
        maxMarks: candidate.question.maxMarks,
        priority: isHighPriority ? "high" : "medium",
        reasons: candidate.reasons,
        initialMark: candidate.initialGrade.mark,
        initialConfidence: candidate.initialGrade.confidence,
        initialEvidence: candidate.initialGrade.evidence,
        initialReason: candidate.initialGrade.reason,
        secondPassMark: secondMark,
        secondPassConfidence: secondConf,
        secondPassEvidence: p2?.evidence ?? candidate.initialGrade.evidence,
        secondPassReason: p2?.reason ?? "No second-pass note returned.",
        agreement,
        markDelta,
        status: "pending",
      });
    }
  }

  // Sort high priority first, then lowest initial confidence
  allFlags.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority === "high" ? -1 : 1;
    return a.initialConfidence - b.initialConfidence;
  });

  const result: CrosscheckResult = {
    batchId: state.manifest.batchId,
    checkedAt: new Date().toISOString(),
    confidenceThreshold,
    modelCalls,
    estimatedCostUsd,
    flags: allFlags,
  };

  state.crosscheck = result;
  state.crosscheckDone = true;
  state.teacherApproved = false;
  delete state.teacherApproval;
  writeFileSync(join(batchDir, "crosscheck.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  writeFileSync(join(batchDir, "review-queue.json"), JSON.stringify(allFlags, null, 2) + "\n", "utf8");
  saveBatchState(batchDir, state);

  appendAuditLog(getAuditLogPath(batchDir), {
    event: "exam_crosscheck",
    batchId: state.manifest.batchId,
    modelCalls,
    estimatedCostUsd,
    totalFlags: allFlags.length,
    highPriorityFlags: allFlags.filter((f) => f.priority === "high").length,
    disagreements: allFlags.filter((f) => f.agreement === "disagree").length,
    crosscheckDone: true,
  });

  return result;
}
