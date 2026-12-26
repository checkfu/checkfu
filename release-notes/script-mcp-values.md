# Use structured MCP results in scripts

When an MCP tool returns both text and structured content without declaring an output schema, scripts now receive the structured value. Read the fields directly, for example `book.pages`. Tools that return only text still return a string.

Config changes: none.
