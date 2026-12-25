# The Python SDK says why a webhook delivery is refused

`WebhookVerificationError` from `checkfu.verify_webhook` now tells a missing header, a timestamp that is not a number, a timestamp too far from the machine's clock, an unusable signing secret and a signature that does not match apart, in the words of the TypeScript SDK. What is accepted does not change.

Config changes: none.
