# `WebhookVerificationError` is a `CheckfuError`

In the TypeScript SDK, `error instanceof CheckfuError` is now true for the `WebhookVerificationError` that `webhooks.unwrap` and `verifyWebhook` raise, as the errors reference says of every SDK error. A handler that catches `CheckfuError` now also catches a delivery that failed verification.

Breaking: in the TypeScript SDK, `WebhookVerificationError` now also counts as a `CheckfuError`. A webhook handler that checks `error instanceof CheckfuError` before `error instanceof WebhookVerificationError` takes the first branch for a delivery that failed verification, and can answer 500 where it answered 400. Check `WebhookVerificationError` first.

Config changes: none
