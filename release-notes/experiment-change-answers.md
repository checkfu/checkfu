# Each change to an agent experiment answers with the experiment and its next token

Planning, applying, promoting, discarding or undoing an experiment now answers with the whole `experiment` beside its `id`: state, share, both versions with their results, and the `confirmation` token the next change takes. You no longer read the experiment before each change. A token is still refused with 409 once the experiment has changed again.

The SDKs, the CLI and the MCP server return the same field. In the TypeScript SDK `experiment` is optional, because a server of an earlier release does not send it; read the experiment then.

Config changes: none.
