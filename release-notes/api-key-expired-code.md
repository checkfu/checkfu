# The error code api_key_expired is reserved

`ERROR_CODES.apiKeyExpired` (`api_key_expired`) is added to the SDK, and the errors reference lists it with status `401`. Nothing returns it yet. Named API keys with an expiry will use it to refuse a key that has expired.

Config changes: none.
