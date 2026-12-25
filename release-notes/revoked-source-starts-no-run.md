# A revoked endpoint or subscription starts no waiting run

A second copy of an incoming webhook or MCP event no longer starts a run if its endpoint or subscription was revoked while the copy waited for the first one's run to start. It gets a 404 instead.

Config changes: none.
