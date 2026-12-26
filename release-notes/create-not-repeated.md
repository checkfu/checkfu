# A create that already made a session is not repeated

When a workspace runs all the sessions it may, a request that creates a session with a first message is answered with `429`: the session exists, but its first turn did not start. Without an `Idempotency-Key` or `key`, repeating that request makes another session. The answer now has `x-should-retry: false` in that case, so a TypeScript client made with `autoIdempotencyKey: false` no longer makes up to three sessions from one call. The same holds for a message to an agent, and for a test of a channel, which takes no key.

Config changes: none
