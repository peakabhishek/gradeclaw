import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { CalibrationRule, QuestionGrade, Rubric, RubricMatch, RubricQuestion } from "./types.js";
import { formatCalibrationRulesForPrompt } from "./memory.js";

export interface VisionGradeRequest {
  scriptId: string;
  pagePaths: string[];
  rubric: Rubric;
  calibrationRules: CalibrationRule[];
}

export interface VisionGradeResponse {
  model: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  reportedTotal: number;
  questions: QuestionGrade[];
}

export interface CrosscheckQuestionInput {
  question: RubricQuestion;
  initialGrade: QuestionGrade;
  reasons: string[];
}

export interface VisionCrosscheckRequest {
  scriptId: string;
  pagePaths: string[];
  items: CrosscheckQuestionInput[];
  calibrationRules: CalibrationRule[];
}

export interface CrosscheckPassItem {
  questionId: string;
  evidence: string;
  reason: string;
  mark: number;
  confidence: number;
  agreement: "agree" | "disagree" | "borderline";
}

export interface VisionCrosscheckResponse {
  model: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  items: CrosscheckPassItem[];
}

export interface VisionGraderAdapter {
  readonly name: string;
  gradeScript(req: VisionGradeRequest): Promise<VisionGradeResponse>;
  crosscheckQuestions(req: VisionCrosscheckRequest): Promise<VisionCrosscheckResponse>;
}

const GEMINI_FLASH_LITE_INPUT_PER_M = 0.25;
const GEMINI_FLASH_LITE_OUTPUT_PER_M = 1.5;

export function estimateGeminiCostUsd(inputTokens: number, outputTokens: number): number {
  return Number(
    (
      (inputTokens / 1_000_000) * GEMINI_FLASH_LITE_INPUT_PER_M +
      (outputTokens / 1_000_000) * GEMINI_FLASH_LITE_OUTPUT_PER_M
    ).toFixed(6),
  );
}

function mimeFromExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

function buildInlineImageParts(pagePaths: string[]): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  for (let i = 0; i < pagePaths.length; i += 1) {
    const buf = readFileSync(pagePaths[i]);
    parts.push({ text: `--- Page ${i + 1} ---` });
    parts.push({
      inlineData: {
        mimeType: mimeFromExt(pagePaths[i]),
        data: buf.toString("base64"),
      },
    });
  }
  return parts;
}

const GRADE_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          questionId: { type: "string" },
          questionNumber: { type: "integer" },
          evidence: {
            type: "string",
            description: "Exact quote or visual observation of what the student wrote for this question.",
          },
          reason: {
            type: "string",
            description: "Brief grading rationale comparing the student's evidence to the rubric and any calibration rules.",
          },
          rubricMatch: {
            type: "string",
            enum: ["exact", "partial", "none", "illegible"],
          },
          mark: { type: "number" },
          confidence: { type: "number" },
          illegible: { type: "boolean" },
          pages: {
            type: "array",
            items: { type: "integer" },
          },
          appliedCalibrationRules: {
            type: "array",
            items: { type: "string" },
          },
        },
        required: [
          "questionId",
          "questionNumber",
          "evidence",
          "reason",
          "rubricMatch",
          "mark",
          "confidence",
          "illegible",
          "pages",
          "appliedCalibrationRules",
        ],
        // Critical: evidence and reason precede rubricMatch, mark, and confidence
        propertyOrdering: [
          "questionId",
          "questionNumber",
          "evidence",
          "reason",
          "rubricMatch",
          "mark",
          "confidence",
          "illegible",
          "pages",
          "appliedCalibrationRules",
        ],
      },
    },
    reportedTotal: { type: "number" },
  },
  required: ["questions", "reportedTotal"],
  propertyOrdering: ["questions", "reportedTotal"],
};

const CROSSCHECK_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          questionId: { type: "string" },
          evidence: { type: "string" },
          reason: { type: "string" },
          mark: { type: "number" },
          confidence: { type: "number" },
          agreement: {
            type: "string",
            enum: ["agree", "disagree", "borderline"],
          },
        },
        required: ["questionId", "evidence", "reason", "mark", "confidence", "agreement"],
        propertyOrdering: ["questionId", "evidence", "reason", "mark", "confidence", "agreement"],
      },
    },
  },
  required: ["items"],
  propertyOrdering: ["items"],
};

interface GeminiApiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

export class GeminiVisionAdapter implements VisionGraderAdapter {
  readonly name: string;
  private readonly model: string;
  private readonly apiKey: string;

  constructor(options?: { model?: string; apiKey?: string }) {
    this.model = options?.model ?? process.env.GRADECLAW_MODEL ?? "gemini-3.1-flash-lite";
    this.name = `gemini:${this.model}`;
    const key = options?.apiKey ?? process.env.GEMINI_API_KEY;
    if (!key) {
      throw new Error("GEMINI_API_KEY environment variable is required for GeminiVisionAdapter.");
    }
    this.apiKey = key;
  }

  private async callGemini(
    parts: Array<Record<string, unknown>>,
    schema: Record<string, unknown>,
    temperature: number,
  ): Promise<{
    jsonText: string;
    latencyMs: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  }> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    const start = Date.now();
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature,
          responseMimeType: "application/json",
          responseJsonSchema: schema,
        },
      }),
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`Gemini API HTTP ${res.status}: ${errBody.slice(0, 400)}`);
    }
    const payload = (await res.json()) as GeminiApiResponse;
    const jsonText = payload.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    if (!jsonText) {
      throw new Error("Gemini API returned empty JSON candidate.");
    }
    const inputTokens = payload.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = payload.usageMetadata?.candidatesTokenCount ?? 0;
    const estimatedCostUsd = estimateGeminiCostUsd(inputTokens, outputTokens);
    return { jsonText, latencyMs, inputTokens, outputTokens, estimatedCostUsd };
  }

  async gradeScript(req: VisionGradeRequest): Promise<VisionGradeResponse> {
    const rubricLines = req.rubric.questions.map(
      (q) =>
        `${q.id} (Q${q.number}, ${q.type}, max ${q.maxMarks}): ${q.prompt}\n  Correct: ${q.correctAnswer}\n  Criteria: ${q.markingCriteria}`,
    );

    const promptText = [
      `You are an expert exam grader evaluating handwritten script "${req.scriptId}" for "${req.rubric.title}" (total ${req.rubric.totalMarks} marks).`,
      "Carefully inspect every attached page image. Grade EVERY question Q1..Q" + req.rubric.questions.length + " in order.",
      "Rules:",
      "1. Always write what you actually read on the page in 'evidence' and your rationale in 'reason' BEFORE deciding 'rubricMatch', 'mark', and 'confidence'.",
      "2. For MCQs, mark must be 0 or 1 and MUST agree with your evidence and reason. If handwriting is ambiguous (e.g. B vs D), set confidence <= 0.70.",
      "3. For Short_Answer questions, award marks in 0.5 increments between 0 and maxMarks. Set confidence between 0.0 and 1.0 honestly (use < 0.80 whenever handwriting is unclear or partial credit is borderline).",
      "4. If a question is unanswered, set evidence to 'Unanswered', rubricMatch to 'none', mark to 0, confidence to 0.95.",
      "5. If any active teacher calibration rule below applies to a question (including ALL-scope rules), apply it and include its rule ID (e.g. 'CAL-001') in 'appliedCalibrationRules'.",
      "",
      formatCalibrationRulesForPrompt(req.calibrationRules),
      "",
      "RUBRIC:",
      ...rubricLines,
    ].join("\n");

    const parts: Array<Record<string, unknown>> = [
      { text: promptText },
      ...buildInlineImageParts(req.pagePaths),
    ];

    const call = await this.callGemini(parts, GRADE_RESPONSE_SCHEMA, 0);
    const parsed = JSON.parse(call.jsonText) as {
      questions: Array<Omit<QuestionGrade, "maxMarks">>;
      reportedTotal: number;
    };

    const maxById = new Map(req.rubric.questions.map((q) => [q.id, q.maxMarks]));
    const questions: QuestionGrade[] = parsed.questions.map((q) => {
      const maxMarks = maxById.get(q.questionId) ?? 1;
      const clampedMark = Math.max(0, Math.min(maxMarks, Number(q.mark)));
      const clampedConf = Math.max(0, Math.min(1, Number(q.confidence)));
      return {
        ...q,
        mark: clampedMark,
        maxMarks,
        confidence: clampedConf,
        appliedCalibrationRules: Array.isArray(q.appliedCalibrationRules)
          ? q.appliedCalibrationRules
          : [],
      };
    });

    return {
      model: this.model,
      latencyMs: call.latencyMs,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      estimatedCostUsd: call.estimatedCostUsd,
      reportedTotal: Number(parsed.reportedTotal),
      questions,
    };
  }

  async crosscheckQuestions(req: VisionCrosscheckRequest): Promise<VisionCrosscheckResponse> {
    const itemLines = req.items.map(
      (item) =>
        `- ${item.question.id} (${item.question.type}, max ${item.question.maxMarks}): ${item.question.prompt}\n` +
        `  Correct: ${item.question.correctAnswer}\n` +
        `  Initial pass: mark=${item.initialGrade.mark}/${item.question.maxMarks}, conf=${item.initialGrade.confidence}, evidence="${item.initialGrade.evidence}", reason="${item.initialGrade.reason}"\n` +
        `  Flagged because: ${item.reasons.join("; ")}`,
    );

    const promptText = [
      `You are performing an independent SECOND-PASS verification on flagged answers from script "${req.scriptId}".`,
      "Re-read the handwritten pages closely for ONLY the flagged questions listed below.",
      "Write your own 'evidence' and 'reason' first, then your independent 'mark', 'confidence', and 'agreement' ('agree' if same mark, 'disagree' if different mark, 'borderline' if legitimately arguable for a teacher).",
      "",
      formatCalibrationRulesForPrompt(req.calibrationRules),
      "",
      "FLAGGED QUESTIONS TO VERIFY:",
      ...itemLines,
    ].join("\n");

    const parts: Array<Record<string, unknown>> = [
      { text: promptText },
      ...buildInlineImageParts(req.pagePaths),
    ];

    const call = await this.callGemini(parts, CROSSCHECK_RESPONSE_SCHEMA, 0.1);
    const parsed = JSON.parse(call.jsonText) as { items: CrosscheckPassItem[] };

    return {
      model: this.model,
      latencyMs: call.latencyMs,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      estimatedCostUsd: call.estimatedCostUsd,
      items: parsed.items,
    };
  }
}

export class MockVisionAdapter implements VisionGraderAdapter {
  readonly name = "mock:deterministic-v1";

  async gradeScript(req: VisionGradeRequest): Promise<VisionGradeResponse> {
    const appliedIds = req.calibrationRules.map((r) => r.id);
    const questions: QuestionGrade[] = req.rubric.questions.map((q) => {
      const ruleApplies = req.calibrationRules.filter(
        (r) => !r.questionScope || r.questionScope === q.id || r.questionScope === "ALL",
      );
      const ruleIds = ruleApplies.map((r) => r.id);

      // Deliberately create 1 low-confidence MCQ (Q1) and 1 borderline short answer (Q22)
      if (q.number === 1) {
        return {
          questionId: q.id,
          questionNumber: q.number,
          evidence: "Handwritten letter looks like B or D",
          reason: "Ambiguous stroke on Q1; tentatively read as B.",
          rubricMatch: "exact" as RubricMatch,
          mark: 1,
          maxMarks: q.maxMarks,
          confidence: 0.62,
          illegible: false,
          pages: [1],
          appliedCalibrationRules: ruleIds,
        };
      }
      if (q.number === 22) {
        const boosted = ruleIds.length > 0 ? 2 : 1;
        return {
          questionId: q.id,
          questionNumber: q.number,
          evidence: "Model memorised train set; low test score.",
          reason:
            ruleIds.length > 0
              ? `Applied calibration rule ${ruleIds.join(", ")} to award full credit for equivalent phrasing.`
              : "Mentions memorisation but omits the word 'overfitting'.",
          rubricMatch: (boosted === 2 ? "exact" : "partial") as RubricMatch,
          mark: boosted,
          maxMarks: q.maxMarks,
          confidence: boosted === 2 ? 0.88 : 0.72,
          illegible: false,
          pages: [2],
          appliedCalibrationRules: ruleIds,
        };
      }
      return {
        questionId: q.id,
        questionNumber: q.number,
        evidence: `Matches rubric answer (${q.correctAnswer.slice(0, 32)})`,
        reason: "Clear match with rubric.",
        rubricMatch: "exact" as RubricMatch,
        mark: q.maxMarks,
        maxMarks: q.maxMarks,
        confidence: 0.94,
        illegible: false,
        pages: [1],
        appliedCalibrationRules: appliedIds.filter((id) =>
          req.calibrationRules.find((r) => r.id === id && !r.questionScope),
        ),
      };
    });

    const reportedTotal = questions.reduce((sum, q) => sum + q.mark, 0);
    return {
      model: this.name,
      latencyMs: 12,
      inputTokens: 1200,
      outputTokens: 450,
      estimatedCostUsd: 0.000975,
      reportedTotal,
      questions,
    };
  }

  async crosscheckQuestions(req: VisionCrosscheckRequest): Promise<VisionCrosscheckResponse> {
    const items: CrosscheckPassItem[] = req.items.map((item) => {
      if (item.question.number === 1) {
        return {
          questionId: item.question.id,
          evidence: "Second look: loop closes like 'D' rather than 'B'.",
          reason: "Disagrees with pass 1; needs teacher eyes.",
          mark: 0,
          confidence: 0.65,
          agreement: "disagree",
        };
      }
      return {
        questionId: item.question.id,
        evidence: item.initialGrade.evidence,
        reason: "Borderline partial credit; teacher calibration recommended.",
        mark: item.initialGrade.mark,
        confidence: 0.76,
        agreement: "borderline",
      };
    });

    return {
      model: this.name,
      latencyMs: 8,
      inputTokens: 800,
      outputTokens: 200,
      estimatedCostUsd: 0.0005,
      items,
    };
  }
}

export function createVisionAdapter(provider: string, model?: string): VisionGraderAdapter {
  if (provider === "mock") {
    return new MockVisionAdapter();
  }
  return new GeminiVisionAdapter({ model });
}
