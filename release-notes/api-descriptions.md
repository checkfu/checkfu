# Two API descriptions corrected

- Starting an automation run says that it takes no input, and that the run-with-input operation does. `checkfu automations run --help` shows this too.
- `default_config` of an agent's built-in tools lists `history_search` and `history_read` among the tools it never turns on. It left them out before; the behaviour has not changed.

Config changes: none
