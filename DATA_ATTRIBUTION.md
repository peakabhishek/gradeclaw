# Data Attribution

The sample handwritten examination scripts, question paper, and answer key under
`samples/anna-university-cc-by-4/` are derived from the publicly released
**Anna University Handwritten Answer Scripts** dataset hosted on Mendeley Data:

- **Source:** Mendeley Data (`https://data.mendeley.com/datasets/sf3kvjwknt/1`, DOI: `10.17632/sf3kvjwknt.1`)
- **License:** Creative Commons Attribution 4.0 International (**CC BY 4.0**)
  (`https://creativecommons.org/licenses/by/4.0/`)

## PII & Privacy Hygiene

In line with privacy-by-design and India's Digital Personal Data Protection (DPDP) Act:

- Only two clean, anonymous sample script folders (`Student_1/` and `Student_13/`),
  `Question.txt`, and `answerkey.txt` are included for demonstration.
- Any file containing student names, roll/register lists, or personally identifiable
  metadata (including `Student_19`, `Student_MCQ.csv`, and `file.txt`) is strictly
  excluded from this repository and actively blocked at runtime by GradeClaw's
  `before_tool_call` guardrail hook.
- `samples/anna-university-cc-by-4/rubric.json` is an original MIT-licensed
  structured rubric authored specifically for GradeClaw.
