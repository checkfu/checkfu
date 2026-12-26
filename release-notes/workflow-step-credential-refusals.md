# Workflow steps say why a credential was refused

When the sign-in behind a credential no longer works, an Automation `tool` step now ends with `tool_credential_reconnect_required` and names the credential to reconnect. `http` steps already did this with `http_credential_reconnect_required`. Both say what to do: replace its tokens, or sign in again and choose the credential you get in the step.

When a credential was refused and the request had no effect, `http` steps and OpenAPI `tool` steps now give the reason instead of asking you to check the destination. The error types stay `http_failed` and `tool_failed`. An OpenAPI `tool` step with `idempotent: true` and `retry` now tries again after such a refusal.

Breaking: if your code compares a `tool` step's `error.type`, handle `tool_credential_reconnect_required` as well as `tool_failed` and `tool_unavailable`.

Config changes: none
