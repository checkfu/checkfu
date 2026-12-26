# A session token ends with the sign-in or app connection that minted it

Breaking: a session token minted from a Dashboard sign-in, or by an app that a person connected, now ends when that sign-in or connection ends: when the person signs out, when the app is disconnected, when the API key the person signed in with is archived or expires, or when the sign-in expires. The CLI signed in through the browser and MCP clients are such apps. A sign-in lasts at most one hour, so these tokens do too, even with `ttl_seconds: 86400`. Event streams opened with such a token end too. An app that renews its access keeps the tokens it minted; after the person signs in again and connects it anew, it has to mint new ones. Read `expires_at` from the answer and mint a new token when it passes, or mint with an API key.

Tokens minted with an API key do not change, and tokens minted before the update keep the time they were given.

Config changes: none.
