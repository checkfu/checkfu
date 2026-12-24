# An idle session's event stream opens at once behind a proxy

`GET /v1/sessions/{session_id}/events/stream` now sends its first `: keepalive` comment when it opens, then one every 15 seconds. Before, the first came after 15 seconds, and a proxy that waits for the first byte held back the response until then. The Dashboard's Worker did this, so its live connection to an idle session took 15 seconds to open.

Config changes: none
