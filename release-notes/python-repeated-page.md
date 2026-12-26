# Python stops when the API repeats a page cursor

`Checkfu.pages` and `AsyncCheckfu.pages` now raise `httpx.RemoteProtocolError` before requesting the same page twice or following a cursor that is not a string. Previously a server returning a cycle of cursors could make the client request the same pages indefinitely.

Config changes: none.
