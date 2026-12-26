# A refused model request is not missing usage

`unreported_usage_requests` in a Session's usage counts the settled requests whose token counts are unknown. A request that the provider refused without a charge, such as with `429`, `503`, `400` or `401`, used no tokens and is not among them, and `GET /v1/sessions/{session_id}/usage/requests` lists it with a `usage` of 0 tokens instead of `null`.

A request that got no answer, whose answer was cut, or that a gateway answered with `504` or `524` still counts as unreported, with a `usage` of `null`.

Config changes: none
