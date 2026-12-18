name: grade-batch
args:
  batchDir:
    default: "./runs/batch-1"
  scriptsDir:
    default: "./samples/anna-university-cc-by-4"
  rubricPath:
    default: "./samples/anna-university-cc-by-4/rubric.json"
  workspaceDir:
    default: "./runs/workspace"
  scriptFilter:
    default: ""
  provider:
    default: "gemini"
steps:
  - id: ingest
    command: "node dist/cli/step-ingest.js"
  - id: grade
    command: "node dist/cli/step-grade.js"
    stdin: $ingest.stdout
  - id: crosscheck
    command: "node dist/cli/step-crosscheck.js"
    stdin: $grade.stdout
  - id: review
    command: "node dist/cli/step-review-queue.js"
    stdin: $crosscheck.stdout
    approval: required
  - id: export
    command: "node dist/cli/step-export.js --from-lobster-approval"
    stdin: $review.stdout
    condition: $review.approved
