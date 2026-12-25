# A failed model request says what to do next

The error of a failed turn now names the next step in three cases where it had only the provider's words:

- The provider does not have the model, or does not offer it to the key: choose another model on the Agent, and switch the Session with `POST /v1/sessions/{session_id}/runtime`.
- The conversation does not fit into the model's context window: send a shorter message, start a new Session, or switch to a model with a larger context window.
- The answer broke off before it was complete: send the message again.

A conversation that does not fit now has the error type `prompt_too_long`, as the events reference says. It was `model_request_failed_error`. If you filter on that type to find these failures, filter on `prompt_too_long` as well.

Config changes: none
