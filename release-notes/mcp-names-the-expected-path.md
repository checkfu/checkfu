# MCP tools say what a path, agent ID or message must look like

A call to an MCP tool with a path that does not start with `/v1/`, an agent ID with other characters, or a blank message was refused with a regular expression. The answer now says it in words, such as "Expected a path that starts with /v1/, such as /v1/agents".

Config changes: none.
