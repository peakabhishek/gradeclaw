import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyTeacherDecision,
  approveBatch,
  ExportBlockedError,
  exportBatchReport,
  getAuditLogPath,
  gradeSingleScript,
  GuardrailError,
  ingestBatch,
  loadCalibrationRules,
  MockVisionAdapter,
  runCrosscheck,
  saveCalibrationRule,
} from "../core/index.js";
import pluginEntry from "../plugin/index.js";

const SAMPLE_ROOT = resolve("samples/anna-university-cc-by-4");
const SAMPLE_RUBRIC = join(SAMPLE_ROOT, "rubric.json");

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

type HookHandler = (event: { toolName: string; params?: Record<string, unknown> }) => unknown;

function createMockPluginApi() {
  const tools: Array<{ name: string; label?: string; execute: (id: string, params: unknown) => Promise<unknown> }> = [];
  const hooks: Array<{ name: string; handler: HookHandler; opts?: unknown }> = [];
  const api = {
    pluginConfig: {},
    registerTool(tool: { name: string; label?: string; execute: (id: string, params: unknown) => Promise<unknown> }) {
      tools.push(tool);
    },
    on(name: string, handler: HookHandler, opts?: unknown) {
      hooks.push({ name, handler, opts });
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pluginEntry.register(api as any);
  return { tools, hooks };
}

describe("GradeClaw plugin registration & before_tool_call guardrails", () => {
  it("registers all 5 tools with labels and the before_tool_call hook", () => {
    const { tools, hooks } = createMockPluginApi();
    expect(tools.map((t) => t.name)).toEqual([
      "exam_ingest",
      "exam_grade_script",
      "exam_crosscheck",
      "exam_review_queue",
      "exam_export_report",
    ]);
    for (const tool of tools) {
      expect(typeof tool.label).toBe("string");
      expect(tool.label!.length).toBeGreaterThan(0);
    }
    expect(hooks.some((h) => h.name === "before_tool_call")).toBe(true);
  });

  it("blocks excluded PII filenames (Student_19, Student_MCQ.csv, file.txt, name-list) in before_tool_call and logs to audit.jsonl", () => {
    const { hooks } = createMockPluginApi();
    const hook = hooks.find((h) => h.name === "before_tool_call")!.handler;
    const tmp = makeTempDir("gradeclaw-pii-");
    const batchDir = join(tmp, "batch");

    const blockedCases = [
      { toolName: "exam_ingest", params: { batchDir, scriptsDir: "/data/Student_19" } },
      { toolName: "exam_grade_script", params: { batchDir, scriptId: "Student_19" } },
      { toolName: "exam_ingest", params: { batchDir, rubricPath: "/data/Student_MCQ.csv" } },
      { toolName: "exam_ingest", params: { batchDir, scriptsDir: "/data/file.txt" } },
      { toolName: "exam_ingest", params: { batchDir, scriptsDir: "/data/student_names_roster.csv" } },
    ];

    for (const c of blockedCases) {
      const res = hook(c) as { block?: boolean; blockReason?: string } | undefined;
      expect(res?.block).toBe(true);
      expect(res?.blockReason).toContain("PII guardrail");
    }

    const auditLines = readFileSync(getAuditLogPath(batchDir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; guardrail?: string });
    expect(auditLines.length).toBe(blockedCases.length);
    expect(auditLines.every((e) => e.event === "before_tool_call_blocked")).toBe(true);
  });

  it("blocks Student_19 and Student_MCQ.csv at ingestBatch core level", () => {
    const tmp = makeTempDir("gradeclaw-ingest-pii-");
    const badScripts = join(tmp, "scripts");
    mkdirSync(join(badScripts, "Student_19"), { recursive: true });
    writeFileSync(join(badScripts, "Student_19", "Student_19_p3.jpg"), Buffer.from("fake"));

    expect(() =>
      ingestBatch({
        batchDir: join(tmp, "batch"),
        scriptsDir: badScripts,
        rubricPath: SAMPLE_RUBRIC,
        workspaceDir: join(tmp, "ws"),
      }),
    ).toThrow(GuardrailError);
  });

  it("blocks model calls when per-batch call cap or cost cap is reached", async () => {
    const { hooks } = createMockPluginApi();
    const hook = hooks.find((h) => h.name === "before_tool_call")!.handler;
    const tmp = makeTempDir("gradeclaw-cap-");
    const batchDir = join(tmp, "batch");
    const wsDir = join(tmp, "ws");

    ingestBatch({
      batchDir,
      scriptsDir: SAMPLE_ROOT,
      rubricPath: SAMPLE_RUBRIC,
      workspaceDir: wsDir,
      scriptFilter: ["Student_1"],
      maxModelCalls: 1,
      maxCostUsd: 0.5,
    });

    const adapter = new MockVisionAdapter();
    // First call succeeds (calls = 1 == maxModelCalls 1)
    await gradeSingleScript({ batchDir, scriptId: "Student_1", adapter });

    // Hook must now block a second model call
    const hookResult = hook({
      toolName: "exam_crosscheck",
      params: { batchDir },
    }) as { block?: boolean; blockReason?: string } | undefined;
    expect(hookResult?.block).toBe(true);
    expect(hookResult?.blockReason).toMatch(/cap exceeded/i);

    // Core crosscheck must also enforce the cap directly
    await expect(runCrosscheck({ batchDir, adapter })).rejects.toThrow(GuardrailError);
  });
});

describe("MEMORY.md rubric calibration round-trip", () => {
  it("persists teacher calibration rules to MEMORY.md and memory/YYYY-MM-DD-grading.md and reloads them", () => {
    const ws = makeTempDir("gradeclaw-mem-");
    const saved = saveCalibrationRule(ws, {
      rule: "Award full 2/2 on Q22 if student explains training memorisation vs poor test generalisation even without the word overfitting.",
      questionScope: "Q22",
      sourceBatch: "batch-1",
      date: "2026-12-18",
    });

    expect(saved.rule.id).toBe("CAL-001");
    expect(existsSync(saved.memoryPath)).toBe(true);
    expect(existsSync(saved.dailyLogPath)).toBe(true);
    expect(saved.dailyLogPath.endsWith("2026-12-18-grading.md")).toBe(true);

    const loaded = loadCalibrationRules(ws);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe("CAL-001");
    expect(loaded[0].questionScope).toBe("Q22");
    expect(loaded[0].rule).toContain("training memorisation");
  });
});

describe("End-to-end 2-batch mock pipeline, export gating & audit integrity", () => {
  it("gates export until high-priority flags are resolved, persists calibration to Batch 2, and maintains append-only audit.jsonl", async () => {
    const tmp = makeTempDir("gradeclaw-e2e-");
    const wsDir = join(tmp, "workspace");
    const batch1Dir = join(tmp, "batch-1");
    const batch2Dir = join(tmp, "batch-2");
    const adapter = new MockVisionAdapter();

    // --- Batch 1: Student_1 ---
    ingestBatch({
      batchDir: batch1Dir,
      scriptsDir: SAMPLE_ROOT,
      rubricPath: SAMPLE_RUBRIC,
      workspaceDir: wsDir,
      scriptFilter: ["Student_1"],
    });

    const g1 = await gradeSingleScript({ batchDir: batch1Dir, scriptId: "Student_1", adapter });
    expect(g1.questions).toHaveLength(35);
    expect(g1.calibrationRulesUsed).toHaveLength(0);
    expect(g1.questions.find((q) => q.questionId === "Q22")?.mark).toBe(1);

    const cc1 = await runCrosscheck({ batchDir: batch1Dir, adapter });
    expect(cc1.flags.length).toBeGreaterThanOrEqual(2);
    const highFlags = cc1.flags.filter((f) => f.priority === "high");
    expect(highFlags.length).toBeGreaterThanOrEqual(1);

    // Export must fail while high-priority flag is pending
    expect(() => exportBatchReport({ batchDir: batch1Dir })).toThrow(ExportBlockedError);

    // Resolve all high-priority flags and save a calibration rule for Q22
    for (const f of highFlags) {
      applyTeacherDecision({
        batchDir: batch1Dir,
        flagId: f.flagId,
        action: "adjust_marks",
        finalMark: f.questionId === "Q1" ? 0 : f.maxMarks,
        note: "Reviewed handwritten scan.",
      });
    }
    const q22Flag = cc1.flags.find((f) => f.questionId === "Q22");
    expect(q22Flag).toBeDefined();
    const decided = applyTeacherDecision({
      batchDir: batch1Dir,
      flagId: q22Flag!.flagId,
      action: "adjust_marks",
      finalMark: 2,
      note: "Equivalent phrasing accepted.",
      calibrationRule: "Accept 'memorised train set + low test score' as full 2/2 credit for Q22.",
      calibrationScope: "Q22",
      date: "2026-12-18",
    });
    expect(decided.savedCalibration?.rule.id).toBe("CAL-001");

    // Resolved flags alone are not enough: teacher must explicitly approve the batch
    expect(() => exportBatchReport({ batchDir: batch1Dir })).toThrow(ExportBlockedError);
    approveBatch({ batchDir: batch1Dir });

    // Export now succeeds
    const exp1 = exportBatchReport({ batchDir: batch1Dir });
    expect(existsSync(exp1.reportHtmlPath)).toBe(true);
    expect(existsSync(exp1.gradebookCsvPath)).toBe(true);
    expect(existsSync(exp1.misconceptionsJsonPath)).toBe(true);

    const html1 = readFileSync(exp1.reportHtmlPath, "utf8");
    expect(html1).toContain("CAL-001");
    expect(html1).toContain("Student_1");

    const audit1 = readFileSync(exp1.auditLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string });
    const events1 = audit1.map((e) => e.event);
    expect(events1).toContain("exam_ingest");
    expect(events1).toContain("exam_grade_script");
    expect(events1).toContain("exam_crosscheck");
    expect(events1).toContain("exam_export_blocked");
    expect(events1).toContain("teacher_decision");
    expect(events1).toContain("exam_export_report");

    // --- Batch 2: Student_13 (same workspace -> auto-loads CAL-001) ---
    ingestBatch({
      batchDir: batch2Dir,
      scriptsDir: SAMPLE_ROOT,
      rubricPath: SAMPLE_RUBRIC,
      workspaceDir: wsDir,
      scriptFilter: ["Student_13"],
    });
    const g2 = await gradeSingleScript({ batchDir: batch2Dir, scriptId: "Student_13", adapter });
    expect(g2.calibrationRulesUsed.map((r) => r.id)).toEqual(["CAL-001"]);
    const q22Batch2 = g2.questions.find((q) => q.questionId === "Q22");
    expect(q22Batch2?.mark).toBe(2);
    expect(q22Batch2?.appliedCalibrationRules).toContain("CAL-001");

    const cc2 = await runCrosscheck({ batchDir: batch2Dir, adapter });
    expect(cc2.flags.length).toBeGreaterThanOrEqual(1);
    for (const f of cc2.flags.filter((x) => x.priority === "high")) {
      applyTeacherDecision({ batchDir: batch2Dir, flagId: f.flagId, action: "approve" });
    }
    approveBatch({ batchDir: batch2Dir });
    const exp2 = exportBatchReport({ batchDir: batch2Dir });
    expect(existsSync(exp2.reportHtmlPath)).toBe(true);
  });
});
