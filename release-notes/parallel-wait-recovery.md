# Resume parallel Automations after a child times out

If the server restarts while an Automation is waiting for the remaining branches, the run resumes without restarting the fork. The parallel step reports `workflow_child_timeout` even when the child confirms cancellation immediately.

Config changes: none
