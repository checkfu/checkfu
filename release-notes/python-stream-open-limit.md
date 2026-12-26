# The Python client waits at most 60 seconds for a stream to open

`client.sessions.events.stream` on `Checkfu` and `AsyncCheckfu` gives up an attempt to open the stream after 60 seconds without an answer and tries again after the last event. It used to wait for the whole `timeout`, ten minutes without one, on each attempt. A shorter `timeout=` still applies.

Config changes: none.
