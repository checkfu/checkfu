# Python: one error for a webhook that cannot be used

`verify_webhook` in the Python SDK now raises `WebhookVerificationError` for a correctly signed body that is not a webhook event, as it already does for a bad signature. It used to raise a plain `ValueError` or a JSON error, so a receiver that catches only `WebhookVerificationError` answered `500` instead of `401`. `WebhookVerificationError` is still a `ValueError`.

Config changes: none
