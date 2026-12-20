# A code-mode script may run for up to 15 minutes

A `codemode` script now runs for five minutes by default, not two, and can ask for up to 15 minutes with `timeout_ms` in its `@options` header. Its deadline never goes past the end of its turn, so an agent that needs long scripts also needs a `turn_timeout_seconds` to match. The per-call and total tool-call limits are unchanged.

Config changes: none
