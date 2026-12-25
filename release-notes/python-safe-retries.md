# The Python client repeats every call that is safe to repeat

A create that takes an `idempotency_key` now always carries one, so the Python client can send it again after a cut connection or a `5xx` and still make one change. Any other write is sent again only when no connection was made or the API answered `429`. `APIError` has `retry_after`, and the error of a write that may have been made says what to do next.

Config changes: none.
