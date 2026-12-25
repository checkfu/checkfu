# `checkfu sessions connect` says when a tool server asks for input

When an MCP server stops a call to ask for input, `checkfu sessions connect` names the server, shows what it asked, and prints the JSON results that accept and decline the request. `/answer` takes that JSON result and refuses text that is not a JSON object, because the session would read such text as a decline.

Config changes: none.
