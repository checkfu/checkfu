# A replay gives large tool results in full

A replay of a turn gives each tool call its recorded result of up to 100,000 characters; the model reads its first 51,200 bytes. For a larger result the turn itself may have shown a different note or preview. A turn whose tool results are over 1,048,576 bytes together answers 400 and is not replayed. A turn with a tool result that cannot be read answers 409.

Config changes: none.
