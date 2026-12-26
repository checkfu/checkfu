# The Python client opens a silent event stream again

`client.sessions.events.stream` on `Checkfu` and `AsyncCheckfu` counts a connection that brings nothing for 60 seconds as cut and opens the stream again after the last event, so no event is lost or repeated. The server sends a keepalive every 15 seconds, so a session that is only idle keeps its connection. An attempt to open the stream also ends after 60 seconds without an answer, and is made again. A `timeout=` shorter than 60 seconds applies to streams as well. A longer one, or `None`, holds for the other calls.

Config changes: none.
