# Wrong API keys from one address are throttled

An address that sends more than 100 different wrong API keys in a minute gets 429 with `Retry-After` for its wrong keys for the next minute. Right keys still work from there: one that has worked is let through, and a new one is looked up, up to 10 lookups in 10 seconds. A client that repeats one wrong key gets 401 each time and does not count against its address. Requests from Cloudflare Workers, which all share one address, are counted by the zone that sent them. Before, every well-formed wrong key cost a lookup in the directory that all workspaces share.

The API Worker has two new rate-limit bindings, `FAILED_KEY_RATE` and `FAILED_KEY_LOOKUP_RATE`. The MCP server passes the address of its caller on to the API.

Config changes: none
