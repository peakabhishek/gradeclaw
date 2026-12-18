# GradeClaw

**GradeClaw** is a standalone, open-source **OpenClaw** workflow package for grading handwritten examination scripts with human-in-the-loop teacher review, privacy guardrails, a targeted second-pass crosscheck, and persistent rubric calibration.

Built for **OpenClaw Challenge: Round 2** (*Track: Workshop Wonders*).

---

## Why GradeClaw Is Not a Chatbot Wrapper

Grading handwritten exams reliably requires structured state, verifiable guardrails, targeted double-checking, and durable human approval before grades are released. GradeClaw combines **four native OpenClaw primitives** into one cohesive system:

```text
  [1. Workspace Skill: /exam-grader (skills/exam-grader/SKILL.md)]
                     │
                     ▼
  [2. Lobster Resumable Pipeline: pipelines/grade-batch.lobster]
      ingest ──► grade ──► crosscheck ──► review (approval: required) ──► export
                     │                         │   ▲
                     │                         ▼   │ resumeToken (--approve yes)
                     │              [Teacher reviews flagged items]
                     │                         │
                     │                         ▼
  [3. Native OpenClaw Plugin]     [4. OpenClaw Markdown Memory]
      5 tools + before_tool_call      MEMORY.md + memory/YYYY-MM-DD-grading.md
      (PII blocklist, call/cost       (learned rubric calibration rules auto-applied
       cap, append-only audit.jsonl)   to subsequent batches)
```

1. **Native OpenClaw Plugin (`openclaw.plugin.json`, `src/plugin/index.ts`):**
   - Registers five typed tools via `api.registerTool`: `exam_ingest`, `exam_grade_script`, `exam_crosscheck`, `exam_review_queue`, and `exam_export_report`.
   - Enforces a `before_tool_call` hook that blocks excluded PII/name-list files, enforces per-batch model-call and estimated-USD cost caps, and writes an append-only `audit.jsonl` trail.
2. **Lobster Resumable Pipeline (`pipelines/grade-batch.lobster`):**
   - Runs `ingest → grade → crosscheck` and pauses at a durable `approval: required` checkpoint, returning a single-use `resumeToken` and prioritised teacher review queue.
   - Resuming after teacher overrides runs `export` without re-grading scripts.
3. **Shareable Workspace Skill (`skills/exam-grader/SKILL.md`):**
   - AgentSkills YAML frontmatter (`user-invocable: true`) exposing `/exam-grader`, instructing OpenClaw when to run full batches vs. single re-grades and how to surface only low-confidence items.
4. **OpenClaw Markdown Memory for Rubric Calibration (`MEMORY.md` + `memory/YYYY-MM-DD-grading.md`):**
   - When a teacher adjusts a mark and records a calibration rule, GradeClaw persists it to OpenClaw workspace memory so future batches automatically inject and apply the rule.

---

## Quickstart

```bash
# 1. Install dependencies and build
npm install
npm run build

# 2. Run offline unit & integration tests (uses MockVisionAdapter, $0)
npm test

# 3. Configure runtime API key (never commit .env)
cp .env.example .env
export GEMINI_API_KEY="your-key-here"
```

### Validate & Install the OpenClaw Plugin

```bash
openclaw plugins validate --entry ./dist/plugin/index.js
openclaw plugins install --link . --accept-capabilities
openclaw plugins doctor
```

### Run the Resumable Lobster Pipeline (2-Batch Calibration Demo)

```bash
# Batch 1: Grade Student_1 -> pauses at teacher approval checkpoint
lobster run --mode tool pipelines/grade-batch.lobster \
  --args-json '{"batchDir":"./runs/demo/batch-1","workspaceDir":"./runs/demo/workspace","scriptFilter":"Student_1"}'

# Teacher resolves the flagged items (example from the live run: Q35 adjusted to 0.5/2)
# and records a reusable rubric calibration rule in MEMORY.md ([CAL-001], scope ALL)
node dist/cli/review-cli.js \
  --batch-dir ./runs/demo/batch-1 \
  --flag-id Student_1:Q35 \
  --action adjust_marks \
  --mark 0.5 \
  --note "Mentions margin/distance concept in SVM; award 0.5 partial credit." \
  --calibration-rule "On 2-mark Short_Answer questions, award 0.5 partial credit when the student mentions a relevant core concept or keyword even if the full explanation is incomplete." \
  --scope ALL

# If exporting directly with exam_export_report (not via Lobster resume), record the
# explicit teacher batch approval first:
node dist/cli/review-cli.js --batch-dir ./runs/demo/batch-1 --approve-batch

# Resume Lobster with the single-use resumeToken and --approve yes. This records the
# teacher's batch approval, then exports HTML report, CSV, misconceptions.json
# (refused if crosscheck is incomplete or high-priority flags are still pending).
lobster resume --mode tool --token "<resumeToken>" --approve yes

# Batch 2: Grade Student_13 -> automatically loads CAL-001 from MEMORY.md
lobster run --mode tool pipelines/grade-batch.lobster \
  --args-json '{"batchDir":"./runs/demo/batch-2","workspaceDir":"./runs/demo/workspace","scriptFilter":"Student_13"}'
```

---

## Second-Pass Crosscheck

The Pass 2 crosscheck is a **second pass with a targeted prompt** that re-reads only the flagged answers. It uses the **same model** as Pass 1 (default `gemini-3.1-flash-lite`), so it is not an independent model verifier; disagreements between the two passes are surfaced to the teacher rather than resolved automatically.

## Model-Agnostic Vision Adapter

`src/core/vision.ts` defines a clean `VisionGraderAdapter` interface:
- **`GeminiVisionAdapter` (default):** Uses `gemini-3.1-flash-lite` via `GEMINI_API_KEY` with strict `responseJsonSchema` and `propertyOrdering` (`evidence` and `reason` precede `mark` and `confidence`, eliminating mark-vs-rationale contradictions).
- **`MockVisionAdapter`:** Deterministic offline adapter for fast unit tests and CI.

---

## Safety, Privacy & Data Attribution

- **Zero secrets in repo:** `GEMINI_API_KEY` is read from `process.env` at runtime only and stripped from all logs.
- **DPDP Act / PII Guardrails (filename/path-based):** The guard checks file and folder **names/paths**, resolving symlinks with `realpathSync` so a renamed symlink cannot point at an excluded file. It blocks `Student_19`, `Student_MCQ.csv`, `file.txt`, name-list patterns, and generic roster patterns (`names.csv`, `*_list.csv`, `register*`, case-insensitive). It is **not** content-based OCR redaction: it does not inspect what is written inside an image or file. Excluded files are kept out of the repo and blocked at runtime by both the `before_tool_call` hook and the core functions (so Lobster CLI runs are covered too).
- **Export gate:** `exam_export_report` exports only when `crosscheckDone` and `teacherApproved` are both true and no high-priority flag is pending. There is no `forceApprove` bypass. Teacher batch approval is explicit: `exam_review_queue` with `action: "approve_batch"`, `review-cli.js --approve-batch`, or resuming Lobster with `--approve yes`.
- **Cost caps:** `maxModelCalls` and `maxCostUsd` are clamped to hard maxima (50 calls, $2.00). Each model call reserves 1 call and an estimated $0.05 **before** it runs.
- **Audit trail:** Core functions write `audit.jsonl` entries with `source: "core"` on both the plugin and Lobster CLI paths; the plugin hook adds pre-execution entries with `source: "plugin_hook"`.
- **Sample Data License:** Sample scripts under `samples/anna-university-cc-by-4/` are from the **Anna University Handwritten Answer Scripts** dataset (CC BY 4.0, Mendeley Data `sf3kvjwknt/1`). See [DATA_ATTRIBUTION.md](./DATA_ATTRIBUTION.md).
- **Code License:** MIT. See [LICENSE](./LICENSE).
