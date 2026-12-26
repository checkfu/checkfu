# Python errors carry the server's explanation

`checkfu.APIError` has a new attribute `message`: what the server says about the failure, or `None` when its answer has no explanation. Until now it had to be read from `error.body["error"]["message"]`. It may quote what you sent, so do not log it blindly. The error's own text does not change.

An `httpx.ConnectError` or `httpx.ConnectTimeout` from the client now names the server it tried and the setting to check: `[Errno 61] Connection refused. Cannot reach http://127.0.0.1:8787. Check base_url or CHECKFU_BASE_URL.`

Config changes: none.
