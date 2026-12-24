# An API session can offer to connect an account

Create a session with `connect: { vault_id, return_url }` and the agent can hand the person a link that connects an account, as it already could in a direct chat channel conversation. Before, only a channel could turn this on.

`vault_id` is one of the session's `vault_ids`, and the account is saved there. When the agent needs a service, its `request_connection` tool returns a link that works for 15 minutes. The agent gives it in its reply, and the `agent.tool_result` event carries it, so your app can show its own button. The person's next message can use the account. `return_url` is where the browser goes afterwards.

An API key needs `vaults:write` as well as `sessions:write` to create such a session, because the link saves a credential in the vault.

Everyone who talks to the session can get the link, so give it a vault that belongs to that person. `GET /v1/capabilities` lists `session_connect`.

Config changes: none.
