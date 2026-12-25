# MCP search says when what you ask for is not available over MCP

Some operations exist only in the Dashboard, the CLI and the HTTP API, such as removing a workspace member or creating an API key. When one of them fits a search better than every endpoint MCP offers, the answer of `search` now names it in `note` and lists no endpoint that deletes, archives or revokes.

A search that removes one thing from another, such as "remove a comment from the workspace", lists an endpoint that would delete or archive the workspace after all others.

Config changes: none.
