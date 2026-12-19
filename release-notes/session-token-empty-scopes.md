# A session token asked for with no scopes is refused

`POST /v1/sessions/{id}/token` with `scopes: []` answers 400 instead of minting a token with every scope. Leaving `scopes` out still grants `events:read`, `events:write` and `actions:respond`.

Config changes: none
