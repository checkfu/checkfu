# A session's event stream opens at once

`GET /v1/sessions/{session_id}/events/stream` sends a keepalive comment as soon as it opens. Before, the stream of a session with nothing to report sent its first byte after 15 seconds, and a client behind a proxy that holds a response's headers until its body starts, such as the dashboard, saw no stream until then.

Config changes: none.
