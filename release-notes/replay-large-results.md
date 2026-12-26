# A replay gives large tool results in full

A replay of a turn gives each tool call its recorded result of up to 100,000 characters; the model reads its first 51,200 bytes. For a larger result the turn itself may have shown a different note or preview.

Breaking: a turn whose large tool results a replay left empty before is now refused with 400 when its tool results are over 1,048,576 bytes together, and with 409 when one of them cannot be read. Replay another turn, or send the turn's message to a new session, where the agent calls its tools again.

Config changes: none.
