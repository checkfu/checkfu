# Each change to an agent experiment answers with the experiment and its next token

Planning, applying, promoting, discarding or undoing an experiment now answers with the whole `experiment` beside its `id`: state, share, both versions with their results, and the `confirmation` token the next change takes. You no longer read the experiment before each change. A token is still refused with 409 once the experiment has changed again.

The SDKs, the CLI and the MCP server return the same field. `experiment` is optional: a change that was saved answers with only its `id` when the API key has no `agents:read` scope, when another change came right after it, or when the experiment could not be read back. A server of an earlier release never sends the field. Read the experiment before the next change then.

Config changes: none.
