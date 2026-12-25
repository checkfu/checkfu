# Change the API key of a running Python process

`api_key=` on `Checkfu` and `AsyncCheckfu` also takes a function that returns the key, as `apiKey` does in the TypeScript SDK. The client calls it before every request, so a long-lived process takes up a new key without a new client or a restart. On `AsyncCheckfu` the function may be `async`. An open event stream keeps the key it was opened with until it reconnects.

Config changes: none
