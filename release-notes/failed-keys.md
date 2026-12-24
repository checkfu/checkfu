# Wrong API keys from one address are throttled

An address that sends more than 100 wrong API keys in a minute gets 429 with `Retry-After` for the next minute. Keys that have already worked from there still do, so one broken client does not lock out the others behind the same address. Before, every well-formed wrong key cost a lookup in the directory that all workspaces share.

The API Worker has a new rate-limit binding, `FAILED_KEY_RATE`.

Config changes: none
