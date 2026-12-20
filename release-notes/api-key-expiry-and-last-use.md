# Named API keys can expire, and show when they were last used

`POST /v1/api_keys` takes an optional `expires_at`, an RFC 3339 time in the future. A request with the key at or after that time is refused with `401` and code `api_key_expired`, and the message names the key and its expiry. A time that is not in the future returns `400`.

An API key now has `last_used_at` and `expires_at` (both nullable) in create, retrieve and list. `last_used_at` is written at most once an hour per key, so it can trail the key's latest use by up to an hour.

A key from the earlier tenant-routed key table no longer writes its last use on every request.

When a request sends its key in only one of `Authorization` and `x-api-key`, an expired or refused key's reason is no longer replaced by "Invalid or missing API key."

Config changes: none. A tenant migration adds two nullable columns to `named_api_keys`.
