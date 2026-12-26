# The Python client retries safe calls, walks pages and moves files

Reads, and writes that are safe to repeat, are now sent up to two more times after a lost connection, `408`, `429` or `5xx`, waiting as `Retry-After` says. The client sends an idempotency key by itself where the operation takes one. Before, the first failure was raised. Pass `max_retries=0` to `Checkfu` or `AsyncCheckfu` for the old behaviour.

New: `client.pages(method, ...)` yields every item of a list, `client.files.upload(data, filename=...)` and `client.files.download(file_id)` move files.

Breaking: the Python client needs Python 3.12, the version its tests run on. It said 3.10, which was never tested. Upgrade Python before you upgrade the client.

Config changes: none.
