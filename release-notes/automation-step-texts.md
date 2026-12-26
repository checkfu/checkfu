# Clearer texts for approvals and the end of an automation run

- Creating an automation says how to have a person approve before a step, and how long an `approve` step waits. Searching the MCP server for "ask a person for approval" or "human in the loop" finds it.
- An `agent` step says what `then` does: with it the run waits for the agent's answer; without it, as the last step, the run stays `started` once the session is open and `first_turn` says how the turn ended.
- Retrieving an automation says that it shows the next planned runs.
- `run_budget_micro_usd` has its full description in the API reference, the CLI and MCP. They showed only its unit.

Config changes: none.
