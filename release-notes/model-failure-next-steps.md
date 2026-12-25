# A failed model request says what to do next

The error of a failed turn now names the next step in three cases where it had only the provider's words:

- The provider does not have the model, or does not offer it to the key: choose another model on the Agent, and switch the Session with `POST /v1/sessions/{session_id}/runtime`.
- The conversation does not fit into the model's context window: send a shorter message. If a short one does not fit either, the Agent's instructions and tools are too large for the model: switch the Session to a larger model, or shorten them on the Agent and start a new Session. When it stopped fitting after tools ran, ask for a smaller part of the work.
- The answer broke off before it was complete: send the message again.

When tools had already run in the failed turn, the error says instead that their work is not undone and that the model no longer sees the turn, so the next message should say what is already done.

Breaking: a turn that fails because the conversation does not fit into the model's context window has the error type `prompt_too_long`, as the events reference says. Before, it was `model_request_failed_error`. A webhook, script or filter that looks for `model_request_failed_error` to find these failures has to look for `prompt_too_long` as well.

These failures now also get an instruction suggestion (`GET /v1/agents/{agent_id}/instruction_suggestions`), which already looked for `prompt_too_long`.

Config changes: none
