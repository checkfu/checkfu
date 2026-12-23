# MCP says how to fix a refused API path

Calling a path copied from `search` without filling it in now answers `Replace {session_id} in "/v1/sessions/{session_id}/fork" with its value.` Before, it said the path was "non-canonical". A path that MCP does not offer now points to `search`; before, it only sent you to the Dashboard, CLI or HTTP API. The same calls are allowed and refused as before.

Config changes: none
