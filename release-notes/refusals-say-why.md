# MCP and Python say where a refusal is explained

- The MCP server now passes on why the API refused a key. An expired key is answered with the time it expired and what to do, where it said `Invalid or missing API key.` before.
- A Python traceback of a refused request now says that the server's explanation is in `error.message`. The explanation itself stays out of the traceback, because it may quote what you sent.

Config changes: none
