# Automation retries keep the original receipt

Retrying a request with the same Idempotency-Key now returns the original run and session even if the workflow’s entry or last step has changed. This also covers retrying failed batch items after the batch step has been removed. A different input with the same key returns a conflict even while Checkfu is still saving the receipt.

Config changes: none.
