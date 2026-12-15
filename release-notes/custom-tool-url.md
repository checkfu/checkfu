# A custom tool can name a url that the platform calls for each call of the tool

Set `url` on a `custom` tool to a public HTTPS address. Each call is posted there as JSON with an idempotency key, a signed caller token and the session's vault credential that covers the address, and the answer becomes the tool's result.

Config changes: none
