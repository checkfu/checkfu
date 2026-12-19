# A retired model is refused with the model to use instead

When a provider stops serving a model, Checkfu now says so and names the model to move to.

- Creating an agent, an agent version or a session runtime on a retired model is refused with `400` and the code `model_retired`. The message names the replacement.
- A run of a session still pinned to a retired model ends with a `session.error` of type `model_retired` that names the replacement. The session stays usable, and `POST /v1/sessions/{session_id}/runtime` moves it to the replacement.
- `GET /v1/models/{model_id}` answers a retired model with `usable: false`, `unusable_reason: "model_retired"` and `replaced_by`.

The list covers Claude 2.0, Claude 2.1, Claude 3 Sonnet, both Claude 3.5 Sonnet snapshots, Claude 3 Opus and GPT-4.5 Preview.

Config changes: none
