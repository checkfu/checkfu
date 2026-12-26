# An MCP batch stops when its results pass the tool result limit

`execute_read` and `execute_write` bounded each call's result at 200,000 characters but not the batch, so twenty calls could return four million characters in one tool result. A batch now stops at the call whose result takes the total past 200,000 characters. The error names the calls, keeps the results before it in `results`, and lists the rest in `not_run`. The first call's result is always returned.

Breaking: over MCP, an `execute_read` or `execute_write` batch whose results together exceed 200,000 characters returns `isError: true` where it returned every result. Run the call named in `failed_call` and those in `not_run` in another batch, or ask for less with `limit`. On `execute_write` the API accepted the call in `failed_call`: read the resource and do not send that call again.

Config changes: none
