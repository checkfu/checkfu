# Python refuses a signed webhook body that lacks part of the event

`verify_webhook` in the Python SDK now raises `WebhookVerificationError` for a correctly signed event without an `id`, a `created_at` or a `data` with its own `type` and `id`, as the TypeScript SDK does. A receiver can read those fields without checking them first. Checkfu sends all of them with every delivery, so only events you sign yourself, such as those in your tests, can be refused.

Config changes: none
