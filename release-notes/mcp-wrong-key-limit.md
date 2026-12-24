# MCP answers 429 to an address that sent too many wrong keys

The MCP endpoint answered 503 `service_unavailable` when the API refused a key check with 429. It now passes on the 429, its message and its `retry-after`.

Config changes: none.
