# MCP keeps the results of a batch's earlier calls when a later call fails

`execute_read` and `execute_write` used to answer only the failing call's error, though earlier calls in the batch had run. The error now also carries `results` for the calls before it, `failed_call`, and `not_run` for the calls after it, so a write the API accepted is never hidden and a retry need not repeat it.

Config changes: none
