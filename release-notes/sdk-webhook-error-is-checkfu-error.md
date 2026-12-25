# `WebhookVerificationError` is a `CheckfuError`

In the TypeScript SDK, `error instanceof CheckfuError` is now true for the `WebhookVerificationError` that `webhooks.unwrap` and `verifyWebhook` raise, as the errors reference says of every SDK error. A handler that catches `CheckfuError` now also catches a delivery that failed verification.

Config changes: none
