# Turns record time to first token and time to first tool call

Two new Analytics Engine metrics sit beside `turn_finished`, with the same harness and outcome tags. `turn_first_token` is the milliseconds from a turn's start to the model's first streamed delta. `turn_first_tool` is the milliseconds to the start of the turn's first tool call. Each is written at most once per turn, even when the turn pauses and goes on, and subagent calls don't count. A slow agent can now be told apart as a slow model start or a slow tool.

Config changes: none
