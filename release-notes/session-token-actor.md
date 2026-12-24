# A session token speaks for one person

`POST /v1/sessions/{id}/token` takes an optional `actor`, the person the token speaks for. Every message, run and answer sent with the token is recorded for that person, without naming them in each request. A steering message sent with a token joins only a turn of the token's own person, and waits for the next turn otherwise.

Breaking: the `actor` of what a session token sends comes from the token. A request that names anyone but the token's own person answers 403, and so does an answer to a turn that was started for someone else. A token minted without `actor`, including every token minted before this release, can name no one and cannot answer for a turn that was started for a person. Mint one token per person, with `actor`. Requests made with an API key are unchanged.

Config changes: none
