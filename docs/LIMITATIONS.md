# Checkfu limitations

When a limit affects a user, add a row with a measurement or reproduction before changing the behavior. In the fix, update the row and write `Fixes LIM-123` in the pull request description. Keep the original observation so the change can be checked again.

| ID | Checked | Area | Measurement or reproduction | Status |
| --- | --- | --- | --- | --- |
| LIM-1 | 2026-12-26 | Tool calls | A turn used to stop after 64 calls. Set `max_tool_calls_per_turn` on the Agent and run a turn past the chosen limit. | Configurable from 1 to 1,000, default 500 |
| LIM-2 | 2026-12-26 | Turn duration | Set `turn_timeout_seconds` to 30 and keep the turn busy for longer. Progress alone does not extend that deadline. | Configurable up to 43,200 seconds |
| LIM-3 | 2026-12-26 | Model retries | [Retry policy](../packages/pi/src/Pi/PiModelRetry.ts) allows up to eight retries. With a backup available, the first model gets two retries before switching. | Bounded by the turn deadline |
| LIM-4 | 2026-12-26 | Turn writes | The [plain turn test budget](../apps/api/test/workerd/turn-budget.json) allows 71 SessionDO and 221 PiSession row writes. These are test ceilings. | Production cost unmeasured |
| LIM-5 | 2026-12-26 | API document | At de8ac898ae, `wc -c openapi.json` reports 2,015,734 bytes before compression. | Fixed. Generation enforces a 1,500,000-byte ceiling. Run `bun run openapi:size` for the largest paths and repeated shapes. |
| LIM-6 | 2026-12-26 | Idle sessions | [Three local trials](../benchmarks/session-readers.md) kept readers connected across object reconstruction. Local trials cannot establish billed duration. | Inconclusive on Cloudflare |
| LIM-7 | 2026-12-26 | CLI | `checkfu sessions update --session-id ID --model-spend-limit-micro-usd null` fails before sending a request. Piping `{"model_spend_limit_micro_usd":null}` to the same command without the flag works. | Fixed. Nullable integer flags accept null. |
| LIM-8 | 2026-12-26 | Python packages | On a machine with externally managed Python, run `python3 -m pip install requests`. After `error: externally-managed-environment` the command result ends with the exit code. | Fixed. The workspace now suggests creating a virtual environment and using its pip. |
| LIM-9 | 2026-12-26 | Polling | With an identical-call limit of three, poll the same job twice while queued, twice while running, then once when finished. Compare with three consecutive running results. | [Scripted turns](../packages/pi/test/PiToolLimit.test.ts) finish the changing poll and stop the unchanged poll before another model request. |
| LIM-10 | 2026-12-26 | File edits | Edit a file containing `a a`, first replacing `missing` and then replacing `a`. Both failed calls report `edit` and `error`. | Fixed. Two additional tags separate missing and ambiguous matches by model family. |
| LIM-11 | 2026-12-26 | Tool replies | A model states a price, records it with two tools and stops with an empty reply. The turn fails even though both tools succeeded. | Fixed. [Scripted turns](../packages/pi/test/RunValidation.test.ts) retain the preceding text only when every call in that round succeeded. |
| LIM-12 | 2026-12-26 | Script diagnostics | On line two, call `tools.lookpu` with `lookup` available. The sandbox lists names and reports line three. | [Script tests](../apps/api/test/Api.codemode.test.ts) check the suggested name and location with and without an options line. |
| LIM-13 | 2026-12-26 | MCP script results | Return `structuredContent: {pages: 2}` with plain text and no output schema. A script adding one to `book.pages` gets `NaN`. | Fixed. [Scripts](../apps/api/test/Api.codemode.test.ts) read the object with or without a declared schema and still get a string for plain text. |
