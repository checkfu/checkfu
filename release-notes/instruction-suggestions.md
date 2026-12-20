# Suggested instruction changes, tested on an eval set before they are applied

`GET /v1/agents/{agent_id}/instruction_suggestions` suggests one change to an agent's instructions for each open failure issue whose error type an instruction can help with: `prompt_too_long`, `empty_model_reply` or `model_request_timeout`. Each suggestion gives the sentence added and the whole instructions it makes. Other failures come from the provider, a budget or the setup, and get no suggestion.

`POST /v1/agents/{agent_id}/instruction_suggestions/test` with an `eval_set_id` runs the set against the agent's current version twice: once with its own instructions, and once with each suggestion's, without saving a version. A run that already exists is not started again. `GET …/instruction_suggestions?eval_set_id=` then shows each suggestion beside its newest run of the set. Its `better` says whether the suggestion or the current instructions passed more cases, and the best suggestion comes first. Applying a change is an agent update with the suggestion's `system`, which makes a new version; undoing it is an update with the previous instructions.

The CLI commands are `agents suggest-instructions` and `agents test-instruction-suggestions`. The MCP tools are `agents_suggestInstructions` and `agents_testInstructionSuggestions`.

Config changes: none.
