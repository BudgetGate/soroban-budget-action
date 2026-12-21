# Report preview fixtures (#209)

The reports in this folder are core's stdout, stored so CI can show the Action's report in the
job summary without the Stellar network. `scripts/report-preview.mjs` runs the committed `dist/`
with a stub core that prints one of these files and exits with the matching code.

| File | Exit code | Source |
|------|-----------|--------|
| `pass.md` | 0 | `budget-core` 0.2.8, baseline `core-2.0-counter-v1.json`, new `core-2.0-counter-v1.json` |
| `regression.md` | 1 | `budget-core` 0.2.8, baseline `core-2.0-counter-v1.json`, new `core-2.0-counter-v2.json` |
| `new-functions.md` | 0 | `budget-core` 0.2.8, baseline `core-2.0-counter-v1.json`, new `preview-new-functions.json` |
| `no-baseline.md` | 0 | `budget-core` 0.2.8, empty baseline, new `core-2.0-counter-v1.json` |
| `execution.md` | 1 | `budget-core` 0.2.8 table (empty baseline, new `preview-execution.json`) plus the execution section printed by `FormatExecutions` in core 0.2.8 (`execute_test.go`) |

The `failed-run` preview has no core stdout: the fake core prints an error to stderr and exits 2,
as a real core failure does, and the Action writes its own failed-run note.
