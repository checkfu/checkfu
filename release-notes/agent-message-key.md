# Retry a message to an agent safely

`POST /v1/agents/{agent_id}/message` takes an `Idempotency-Key`. A repeat with the same key sends nothing again and starts no second paid run: it waits for the first message's run and answers with it as it is then. This holds for a new conversation and for one that a `key` holds, where the same `Idempotency-Key` counts once per conversation. After the conversation a `key` held was archived or deleted, a repeat sends the message again, in the new conversation, and is a new paid run. A different message, sender or agent with a key that was used answers 409 with `idempotency_key_reused`.

The MCP `message` tool takes the same value as `idempotency_key`, and an answer that got lost now says to retry with it.

The TypeScript client sends a key of its own with every message. Upgrade the server before the client: a server from before this release ignores the key, and the client now sends a message again after a lost connection.

Config changes: none.
