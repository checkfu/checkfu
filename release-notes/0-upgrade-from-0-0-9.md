# Upgrade from 0.0.9 in this order

Before you deploy:

1. Check the settings. `CHECKFU_API_KEY` needs at least 16 characters, and `CHECKFU_PROVIDERS` cannot use `workspace-default` or `workspace-fast` as the ID of a provider or model: the deploy stops on either. `DEEPSEEK_API_KEY` is no longer read, so be ready to save that key as a provider credential.
2. In apps that follow a session's stream with the TypeScript SDK of 0.0.9 or older, pass `allowUnknownEventTypes: true` to `sessions.events.stream`.
3. Remove `harness` from agent files and from the requests that create or update an agent. Release 0.0.9 does not need it there.

Then deploy the server with the `checkfu` command of this release. At the same time:

- Upgrade every other installed `checkfu` command, such as the one in CI, but not runners, and every app on the TypeScript Effect client: those of 0.0.9 cannot read an agent or a session from the new server.
- In an app that changes a session's model with `POST /v1/sessions/{session_id}/runtime`, drop `harness` from that request: 0.0.9 requires it and this release refuses it.
- In an app that uses session tokens and names an `actor` anywhere, in a token's requests or when its server starts a turn, mint a new token for each person with that `actor`. 0.0.9 refuses the field when a token is minted. This release refuses an `actor` that the token was not minted for, and a token without one cannot answer an approval or a question in a turn started for a person.

After the server, upgrade the runners on your own machines, the TypeScript Promise client and the Python client. An upgraded client sends a request again when its answer is lost, and a server of 0.0.9 can start a second paid run for it. When you upgrade the TypeScript SDK, delete `allowUnknownEventTypes`.

Test the upgrade on a separate stage first. `checkfu deploy --rollback` goes back to 0.0.9 only when the release manifest names it in `rollback_to`, and it keeps the stored data as this release left it. A session that ran a turn on this release runs no more turns on 0.0.9; it goes on once this release is back. A session on `workspace-default` or `workspace-fast` ends for good with its first message on 0.0.9, so give those agents and sessions a model of their own first. Other notes name smaller effects of a rollback on what they describe.

Config changes: none
