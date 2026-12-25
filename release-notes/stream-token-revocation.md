# Revoking a session's tokens ends their open streams

`POST /v1/sessions/{id}/token/revoke` ends the event streams that were opened with the session's earlier tokens, at each stream's next keepalive (15 seconds). Requests with those tokens answer 401 at once, as before.

Config changes: none
