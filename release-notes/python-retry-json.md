# Python retries keep the original JSON body

The synchronous and asynchronous Python clients now encode a JSON body once per call. Changing a nested value while the client waits to retry no longer sends different data under the same idempotency key. A later call uses the updated value.

Config changes: none
