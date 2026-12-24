# Change how hard a Session thinks between turns

`POST /v1/sessions/{session_id}` takes `effort`: `low` to `max` from the next turn, or null to use the Agent version's level again. The conversation continues. It answers 409 while a turn runs. The level was fixed when the Session started, so a hard question needed a new Session.

A model in `GET /v1/models/{model_id}` lists the `efforts` it tells apart, empty for a model that does not reason. `GET /v1/capabilities` names this `session_effort`.

Config changes: none
