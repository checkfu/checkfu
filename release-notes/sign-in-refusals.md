# Sign-in errors say what to do next

A request without a key is refused with `No API key was sent. Send it as Authorization: Bearer <key> or in the x-api-key header.`, from the API and from the MCP server. A wrong key is still refused with "Invalid or missing API key."

A call outside a key's scopes names the scope it needs and one reason: the role of the key's workspace member does not allow it, the access given to an app does not include it, or the key was made without it.

An invalid or expired session token is refused with "Invalid or expired session token. Mint a new one."

Only these messages change. Status codes, error types and access stay the same.

Config changes: none
