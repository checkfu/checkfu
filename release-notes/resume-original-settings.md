# Resuming a failed run uses the settings that run started with

**Resume from** and `POST /v1/automation_runs/{id}/recover` now take the default Agent and its version, prompt, Environment and Session inputs (`resources`, `vault_ids`, credentials, custom tools and approvals) from the failed run, together with its steps and revision. Edits made since then apply to a rerun, not to a resumed run.

If the original Environment or Agent was archived since, or an artifact that the run or its Agent version uses, such as a Skill, was deleted, the resumed run fails at the step that needs it, and the step's error says so. Use **Rerun** to run with the current ones.

Config changes: none
