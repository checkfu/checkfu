# Webhook creation can be retried in every workspace

When creating a webhook fails partway, send the request again. With the same `Idempotency-Key`, the retry returns the one webhook, and it receives its deliveries in every workspace.

Config changes: none.
