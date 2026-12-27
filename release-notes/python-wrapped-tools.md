# Close rejected Python tool coroutines

When a synchronous tool wrapper returns a coroutine, the Python client now closes it before directing you to AsyncCheckfu. This avoids a second warning about an unawaited coroutine.

Config changes: none.
