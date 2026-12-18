export type QuestionType = "MCQ" | "Short_Answer";

export interface RubricQuestion {
  id: string;
  number: number;
  type: QuestionType;
  prompt: string;
  maxMarks: number;
  correctAnswer: string;
  markingCriteria: string;
}

export interface Rubric {
  examId: string;
  title: string;
  totalMarks: number;
  questions: RubricQuestion[];
}

export interface ScriptEntry {
  scriptId: string;
  dir: string;
  pages: string[];
}

export interface GuardrailLimits {
  maxModelCalls: number;
  maxCostUsd: number;
}

export interface BatchManifest {
  batchId: string;
  createdAt: string;
  workspaceDir: string;
  batchDir: string;
  rubricPath: string;
  scriptsRoot: string;
  scripts: ScriptEntry[];
  guardrails: GuardrailLimits;
}

export interface CalibrationRule {
  id: string;
  rule: string;
  questionScope?: string;
  sourceBatch?: string;
  recordedAt: string;
}

export type RubricMatch = "exact" | "partial" | "none" | "illegible";

export interface QuestionGrade {
  questionId: string;
  questionNumber: number;
  evidence: string;
  reason: string;
  rubricMatch: RubricMatch;
  mark: number;
  maxMarks: number;
  confidence: number;
  illegible: boolean;
  pages: number[];
  appliedCalibrationRules: string[];
}

export interface ScriptGradeResult {
  batchId: string;
  scriptId: string;
  model: string;
  gradedAt: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  calibrationRulesUsed: CalibrationRule[];
  questions: QuestionGrade[];
  computedTotal: number;
  reportedTotal: number;
  maxTotal: number;
  sumMismatch: boolean;
}

export interface TeacherDecision {
  action: "approve" | "adjust_marks" | "add_note";
  finalMark: number;
  note?: string;
  calibrationRule?: string;
  calibrationRuleId?: string;
  decidedAt: string;
  decidedBy: string;
}

export interface CrosscheckFlag {
  flagId: string;
  scriptId: string;
  questionId: string;
  questionNumber: number;
  maxMarks: number;
  priority: "high" | "medium";
  reasons: string[];
  initialMark: number;
  initialConfidence: number;
  initialEvidence: string;
  initialReason: string;
  secondPassMark: number;
  secondPassConfidence: number;
  secondPassEvidence: string;
  secondPassReason: string;
  agreement: "agree" | "disagree" | "borderline";
  markDelta: number;
  status: "pending" | "approved" | "adjusted";
  teacherDecision?: TeacherDecision;
}

export interface CrosscheckResult {
  batchId: string;
  checkedAt: string;
  confidenceThreshold: number;
  modelCalls: number;
  estimatedCostUsd: number;
  flags: CrosscheckFlag[];
}

export interface BatchUsage {
  modelCalls: number;
  estimatedCostUsd: number;
  /** USD reserved for in-flight model calls (pre-call reservation). */
  reservedCostUsd?: number;
}

export interface TeacherBatchApproval {
  approvedAt: string;
  approvedBy: string;
  note?: string;
  via: "review_tool" | "review_cli" | "lobster_resume";
}

export interface BatchState {
  manifest: BatchManifest;
  usage: BatchUsage;
  grades: Record<string, ScriptGradeResult>;
  crosscheck?: CrosscheckResult;
  /** True only after the second-pass crosscheck completed for this batch. */
  crosscheckDone: boolean;
  /** True only after an explicit teacher batch approval (and no pending high-priority flags). */
  teacherApproved: boolean;
  teacherApproval?: TeacherBatchApproval;
  exportedAt?: string;
}

export interface ExportArtifacts {
  batchId: string;
  exportedAt: string;
  reportHtmlPath: string;
  gradebookCsvPath: string;
  misconceptionsJsonPath: string;
  auditLogPath: string;
  summary: {
    scriptsExported: number;
    totalFlags: number;
    highPriorityFlags: number;
    resolvedFlags: number;
    activeCalibrationRules: number;
  };
}
