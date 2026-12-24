# The SDK says why a webhook delivery was refused

`webhooks.unwrap` and `unwrapWebhookEvent` now give a separate message for a missing header, an expired timestamp, an invalid signing secret and a signature that does not match. Before, all of them said "Invalid webhook signature or expired timestamp." The error is still `WebhookVerificationError`, and the same deliveries are accepted.

Config changes: none
