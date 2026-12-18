import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { appendAuditLog, assertPathAllowed, getAuditLogPath } from "./guardrails.js";
import { loadBatchState, saveBatchState } from "./grade.js";
import { loadRubric } from "./ingest.js";
import { loadCalibrationRules } from "./memory.js";
import type { ExportArtifacts } from "./types.js";

export type ExportBlockReason =
  | "ungraded_scripts"
  | "crosscheck_not_done"
  | "teacher_not_approved"
  | "high_priority_flags_pending";

export class ExportBlockedError extends Error {
  readonly pendingHighPriorityIds: string[];
  readonly reasons: ExportBlockReason[];

  constructor(message: string, pendingHighPriorityIds: string[], reasons: ExportBlockReason[] = []) {
    super(message);
    this.name = "ExportBlockedError";
    this.pendingHighPriorityIds = pendingHighPriorityIds;
    this.reasons = reasons;
  }
}

export interface ExportInput {
  batchDir: string;
}

function escapeCsv(val: string | number): string {
  const s = String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function escapeHtml(val: string | number): string {
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function exportBatchReport(input: ExportInput): ExportArtifacts {
  const batchDir = resolve(input.batchDir);
  assertPathAllowed(batchDir);

  const state = loadBatchState(batchDir);
  const rubric = loadRubric(state.manifest.rubricPath);
  const ungradedScripts = state.manifest.scripts
    .filter((s) => !state.grades[s.scriptId])
    .map((s) => s.scriptId);
  const flags = state.crosscheck?.flags ?? [];
  const pendingHigh = flags.filter((f) => f.priority === "high" && f.status === "pending");
  const crosscheckDone = state.crosscheckDone === true && Boolean(state.crosscheck);
  const teacherApproved = state.teacherApproved === true;

  // No bypass exists: export requires completed crosscheck, explicit teacher batch approval,
  // and zero pending high-priority flags.
  const reasons: ExportBlockReason[] = [];
  const messages: string[] = [];
  if (ungradedScripts.length > 0) {
    reasons.push("ungraded_scripts");
    messages.push(`${ungradedScripts.length} ingested script(s) have not been graded yet (${ungradedScripts.join(", ")})`);
  }
  if (!crosscheckDone) {
    reasons.push("crosscheck_not_done");
    messages.push("crosscheck has not completed");
  }
  if (!teacherApproved) {
    reasons.push("teacher_not_approved");
    messages.push("the teacher has not approved the batch (use exam_review_queue action approve_batch, review-cli --approve-batch, or resume Lobster with --approve yes)");
  }
  if (pendingHigh.length > 0) {
    reasons.push("high_priority_flags_pending");
    messages.push(`${pendingHigh.length} high-priority flag(s) are still pending teacher review (${pendingHigh.map((f) => f.flagId).join(", ")})`);
  }
  if (reasons.length > 0) {
    const ids = pendingHigh.map((f) => f.flagId);
    appendAuditLog(getAuditLogPath(batchDir), {
      event: "exam_export_blocked",
      batchId: state.manifest.batchId,
      reasons,
      crosscheckDone,
      teacherApproved,
      ungradedScripts,
      pendingHighPriorityIds: ids,
    });
    throw new ExportBlockedError(`Export blocked: ${messages.join("; ")}.`, ids, reasons);
  }

  const calibrationRules = loadCalibrationRules(state.manifest.workspaceDir);
  const exportsDir = join(batchDir, "exports");
  mkdirSync(exportsDir, { recursive: true });

  // 1. Gradebook CSV
  const qHeaders = rubric.questions.map((q) => q.id);
  const csvHeader = [
    "script_id",
    ...qHeaders,
    "total_marks",
    "max_marks",
    "percentage",
    "flags_total",
    "flags_resolved",
  ];
  const csvRows: string[] = [csvHeader.map(escapeCsv).join(",")];

  const scriptGrades = state.manifest.scripts
    .map((s) => state.grades[s.scriptId])
    .filter((g): g is NonNullable<typeof g> => Boolean(g));

  for (const grade of scriptGrades) {
    const byId = new Map(grade.questions.map((q) => [q.questionId, q]));
    const scriptFlags = flags.filter((f) => f.scriptId === grade.scriptId);
    const resolvedCount = scriptFlags.filter((f) => f.status !== "pending").length;
    const pct = grade.maxTotal > 0 ? ((grade.computedTotal / grade.maxTotal) * 100).toFixed(1) : "0.0";
    const row = [
      grade.scriptId,
      ...qHeaders.map((id) => byId.get(id)?.mark ?? 0),
      grade.computedTotal,
      grade.maxTotal,
      `${pct}%`,
      scriptFlags.length,
      resolvedCount,
    ];
    csvRows.push(row.map(escapeCsv).join(","));
  }

  const gradebookCsvPath = join(exportsDir, "gradebook.csv");
  writeFileSync(gradebookCsvPath, csvRows.join("\n") + "\n", "utf8");

  // 2. Class misconception summary
  const questionStats = rubric.questions.map((rq) => {
    const records = scriptGrades
      .map((g) => g.questions.find((q) => q.questionId === rq.id))
      .filter((q): q is NonNullable<typeof q> => Boolean(q));
    const avgMark =
      records.length > 0
        ? Number((records.reduce((s, r) => s + r.mark, 0) / records.length).toFixed(2))
        : 0;
    const pct = rq.maxMarks > 0 ? Number(((avgMark / rq.maxMarks) * 100).toFixed(1)) : 0;
    const misses = records
      .filter((r) => r.mark < rq.maxMarks)
      .map((r) => ({ evidence: r.evidence, reason: r.reason, mark: r.mark }));
    return {
      questionId: rq.id,
      type: rq.type,
      prompt: rq.prompt,
      maxMarks: rq.maxMarks,
      averageMark: avgMark,
      averagePct: pct,
      missedCount: misses.length,
      sampleMisconceptions: misses.slice(0, 3),
    };
  });

  const lowestScoring = [...questionStats]
    .filter((q) => q.missedCount > 0)
    .sort((a, b) => a.averagePct - b.averagePct)
    .slice(0, 10);

  const misconceptions = {
    batchId: state.manifest.batchId,
    examTitle: rubric.title,
    scriptsCount: scriptGrades.length,
    activeCalibrationRules: calibrationRules,
    lowestScoringQuestions: lowestScoring,
    unresolvedMediumFlags: flags.filter((f) => f.priority === "medium" && f.status === "pending"),
  };
  const misconceptionsJsonPath = join(exportsDir, "misconceptions.json");
  writeFileSync(misconceptionsJsonPath, JSON.stringify(misconceptions, null, 2) + "\n", "utf8");

  // 3. Self-contained Teacher Review HTML report
  const auditPath = getAuditLogPath(batchDir);
  const auditLines = existsSync(auditPath)
    ? readFileSync(auditPath, "utf8").trim().split(/\r?\n/).filter(Boolean).length
    : 0;

  const studentRowsHtml = scriptGrades
    .map((g) => {
      const pct = g.maxTotal > 0 ? ((g.computedTotal / g.maxTotal) * 100).toFixed(1) : "0.0";
      const applied = [...new Set(g.questions.flatMap((q) => q.appliedCalibrationRules))];
      return `<tr>
        <td><strong>${escapeHtml(g.scriptId)}</strong></td>
        <td>${g.computedTotal} / ${g.maxTotal} (${pct}%)</td>
        <td>${escapeHtml(g.model)}</td>
        <td>${g.latencyMs} ms</td>
        <td>$${g.estimatedCostUsd.toFixed(5)}</td>
        <td>${applied.length > 0 ? escapeHtml(applied.join(", ")) : "—"}</td>
      </tr>`;
    })
    .join("\n");

  const flagRowsHtml =
    flags.length === 0
      ? `<tr><td colspan="7">No flagged answers in this batch.</td></tr>`
      : flags
          .map(
            (f) => `<tr>
        <td><code>${escapeHtml(f.flagId)}</code></td>
        <td><span class="badge ${f.priority}">${escapeHtml(f.priority)}</span></td>
        <td>${f.initialMark}/${f.maxMarks} (conf ${f.initialConfidence.toFixed(2)})</td>
        <td>${f.secondPassMark}/${f.maxMarks} (${escapeHtml(f.agreement)})</td>
        <td>${escapeHtml(f.reasons.join("; "))}</td>
        <td>${escapeHtml(f.status)}</td>
        <td>${f.teacherDecision ? `${f.teacherDecision.action} → <strong>${f.teacherDecision.finalMark}</strong>${f.teacherDecision.note ? " — " + escapeHtml(f.teacherDecision.note) : ""}` : "—"}</td>
      </tr>`,
          )
          .join("\n");

  const calHtml =
    calibrationRules.length === 0
      ? "<p>No teacher calibration rules recorded yet.</p>"
      : `<ul>${calibrationRules
          .map(
            (r) =>
              `<li><code>${escapeHtml(r.id)}</code> (scope: ${escapeHtml(r.questionScope ?? "ALL")}): ${escapeHtml(r.rule)}</li>`,
          )
          .join("")}</ul>`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>GradeClaw Teacher Review Report — ${escapeHtml(state.manifest.batchId)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 1040px; margin: 2rem auto; padding: 0 1.25rem; color: #1a1f2c; line-height: 1.5; }
    h1, h2 { color: #0f172a; }
    .meta { display: flex; flex-wrap: wrap; gap: 1rem; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 0.9rem 1.1rem; margin-bottom: 1.5rem; }
    table { width: 100%; border-collapse: collapse; margin: 1rem 0 2rem; font-size: 0.92rem; }
    th, td { border: 1px solid #cbd5e1; padding: 0.55rem 0.7rem; text-align: left; vertical-align: top; }
    th { background: #f1f5f9; }
    .badge { display: inline-block; padding: 0.15rem 0.45rem; border-radius: 999px; font-size: 0.78rem; font-weight: 600; text-transform: uppercase; }
    .badge.high { background: #fee2e2; color: #991b1b; }
    .badge.medium { background: #fef3c7; color: #92400e; }
    code { background: #f1f5f9; padding: 0.1rem 0.3rem; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>GradeClaw Teacher Review Report</h1>
  <div class="meta">
    <div><strong>Batch:</strong> ${escapeHtml(state.manifest.batchId)}</div>
    <div><strong>Exam:</strong> ${escapeHtml(rubric.title)}</div>
    <div><strong>Scripts:</strong> ${scriptGrades.length}</div>
    <div><strong>Model Calls:</strong> ${state.usage.modelCalls} / ${state.manifest.guardrails.maxModelCalls}</div>
    <div><strong>Est. Cost:</strong> $${state.usage.estimatedCostUsd.toFixed(5)}</div>
    <div><strong>Audit Entries:</strong> ${auditLines + 1}</div>
  </div>

  <h2>Script Summary</h2>
  <table>
    <thead>
      <tr><th>Script</th><th>Final Score</th><th>Model</th><th>Latency</th><th>Est. Cost</th><th>Calibration Rules Applied</th></tr>
    </thead>
    <tbody>
      ${studentRowsHtml}
    </tbody>
  </table>

  <h2>Second-Pass Crosscheck &amp; Teacher Review Queue</h2>
  <table>
    <thead>
      <tr><th>Flag</th><th>Priority</th><th>Pass 1</th><th>Pass 2</th><th>Flag Reasons</th><th>Status</th><th>Teacher Decision</th></tr>
    </thead>
    <tbody>
      ${flagRowsHtml}
    </tbody>
  </table>

  <h2>Active Workspace Calibration Rules (MEMORY.md)</h2>
  ${calHtml}

  <h2>Top Class Misconceptions (Lowest-Scoring Questions)</h2>
  <ul>
    ${lowestScoring
      .slice(0, 6)
      .map(
        (m) =>
          `<li><strong>${escapeHtml(m.questionId)}</strong> (avg ${m.averageMark}/${m.maxMarks}, ${m.averagePct}%): ${escapeHtml(m.prompt.slice(0, 120))}</li>`,
      )
      .join("\n    ")}
  </ul>
</body>
</html>
`;

  const reportHtmlPath = join(exportsDir, "report.html");
  writeFileSync(reportHtmlPath, html, "utf8");

  const exportedAt = new Date().toISOString();
  state.exportedAt = exportedAt;
  saveBatchState(batchDir, state);

  appendAuditLog(auditPath, {
    event: "exam_export_report",
    batchId: state.manifest.batchId,
    crosscheckDone,
    teacherApproved,
    reportHtmlPath,
    gradebookCsvPath,
    misconceptionsJsonPath,
    scriptsExported: scriptGrades.length,
    totalFlags: flags.length,
    resolvedFlags: flags.filter((f) => f.status !== "pending").length,
  });

  return {
    batchId: state.manifest.batchId,
    exportedAt,
    reportHtmlPath,
    gradebookCsvPath,
    misconceptionsJsonPath,
    auditLogPath: auditPath,
    summary: {
      scriptsExported: scriptGrades.length,
      totalFlags: flags.length,
      highPriorityFlags: flags.filter((f) => f.priority === "high").length,
      resolvedFlags: flags.filter((f) => f.status !== "pending").length,
      activeCalibrationRules: calibrationRules.length,
    },
  };
}
