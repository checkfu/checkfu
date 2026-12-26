# The API says how to start an experiment and what a file trigger hands to a run

The texts that the API reference, the CLI help and MCP search share now hold what you need to go on without the docs:

- `platform_triggers` says that `session.outputs_recorded` starts one run for each turn that saved files, and that the run reads them at `{{trigger.body.files}}`.
- `nodes` says that an `each`, `batch` or `transform` step reads its item at `{{trigger.item}}`. The refusal of a template names it too.
- Changing an experiment starts with a draft, which you save by updating the Agent with `target: "draft"`. The text says so, and says what `promote`, `discard` and `undo` do.
- A profile that follows the latest version stays on the version from before an experiment while it runs.

Two refusals with status `409` have a new message. Planning an experiment without a draft says how to save one. Updating or publishing an Agent during an experiment says to promote or discard it, and says so only when an experiment is running.

Config changes: none.
