# Removing a member also ends the session tokens they made

A session token made with a workspace member's key now follows that member: each request checks that the member is still in the workspace and that their role allows the token's scopes, and an open event stream ends when either stops being true. The session itself stays. While the member cannot be looked up, a request with such a token answers `503` and can be retried. Tokens made with a service key or the root key work as before, and so do tokens made before this release, until they expire.

Breaking: a token made with a member's key stops when the member is removed or their role no longer allows it; use a service key for tokens your application gives out.

Config changes: none.
