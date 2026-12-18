---
name: exam-grader
description: Grade handwritten exam batches with PII guardrails, second-pass crosscheck on low-confidence answers, Lobster teacher-approval checkpoints, and persistent MEMORY.md rubric calibration.
user-invocable: true
---

# Exam Grader (`/exam-grader`)

Use this skill whenever the teacher asks to grade handwritten exam scripts, review flagged answers, calibrate rubric rules, or export audited gradebooks.

## When to run the full batch vs. a single re-grade

- **Full batch (default):** Run the Lobster workflow `pipelines/grade-batch.lobster` with `batchDir`, `scriptsDir`, `rubricPath`, `workspaceDir`, and optional `scriptFilter`. This runs `ingest → grade → crosscheck` and automatically halts at the durable `review` approval checkpoint, returning a `resumeToken` and prioritised teacher review queue.
- **Single-script re-grade:** Call `exam_grade_script` directly when a teacher asks to re-grade one script after adding a new calibration rule or replacing a blurry scan, then call `exam_crosscheck` to refresh the review queue.

## Teacher Review Protocol

1. **Present only flagged items:** Never dump all 35 questions into chat. Show the teacher the prioritised queue from the Lobster checkpoint (high-priority flags first: illegible handwriting, `confidence < 0.70`, pass-1 vs. pass-2 disagreements, or total sum mismatches).
2. **Show both passes:** For each flag, display Pass 1 evidence/mark/confidence alongside Pass 2 evidence/mark/agreement so the teacher can decide in seconds.
3. **Record decisions + calibration rules:** Apply each teacher decision via `exam_review_queue` (`approve`, `adjust_marks`, or `add_note`). Whenever the teacher states a reusable marking preference (e.g., *"accept equivalent phrasing for overfitting"* or *"deduct 0.5 for missing units"*), pass it in `calibrationRule` so GradeClaw writes it to `MEMORY.md` and `memory/YYYY-MM-DD-grading.md`. Future batches automatically load and apply these rules.
4. **Get explicit batch approval, then export:** Once all high-priority flags are resolved, ask the teacher to approve the batch. Resuming the Lobster pipeline with the saved `resumeToken` and `approve: true` records that approval and exports. If the teacher instead asks for `exam_export_report` directly, first call `exam_review_queue` with `action: "approve_batch"`. Export is refused unless crosscheck has completed, the teacher approved the batch, and no high-priority flags remain pending; there is no bypass.

## Safety & Privacy Guardrails

- The PII guard is filename/path-based (symlinks resolved), not content-based OCR redaction. The `before_tool_call` plugin hook blocks excluded PII files (`Student_19`, `Student_MCQ.csv`, `file.txt`, and name-list patterns), enforces per-batch model-call and cost caps, and appends every tool call and teacher override to `audit.jsonl`.
- Never log, print, or commit API keys; `GEMINI_API_KEY` is read from the environment at runtime only.
