# Start cloud machines while command arguments stream

The built-in agent toolset accepts `prewarm`. The default `on_tool_call` overlaps startup with streamed command arguments. Choose `never` for on-demand startup or `at_turn_start` to anticipate another command after a turn used one. An unused speculative start gets a 30-second idle timer.

Config changes: none.
