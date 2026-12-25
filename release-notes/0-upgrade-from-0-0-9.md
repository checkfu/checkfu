# Upgrade from 0.0.9 in this order

The TypeScript SDK has two clients, and they are upgraded at different times: the Promise client, imported from `@checkfu/sdk`, and the Effect client, imported from `@checkfu/sdk/effect`.

Before you deploy:

1. Test the upgrade on a separate stage. Then look for the commit of 0.0.9 under `rollback_to` in `checkfu-release.json`, one of the files of this release on GitHub. If it is not there, `checkfu deploy --rollback` does not go back to 0.0.9.
2. Check the settings. `CHECKFU_API_KEY` needs at least 16 characters, and `CHECKFU_PROVIDERS` cannot use `workspace-default` or `workspace-fast` as the ID of a provider or model: the deploy stops on either. `DEEPSEEK_API_KEY` is no longer read, so have that key at hand for after the deploy.
3. In apps that call `sessions.events.stream` on the Promise client of 0.0.9 or older, pass `allowUnknownEventTypes: true` to it.
4. Remove `harness` from agent files and from the requests that create or update an agent. Release 0.0.9 does not need it there.

Then deploy the server with the `checkfu` command of this release. At the same time:

- Upgrade every other installed `checkfu` command, such as the one in CI, but not runners, and every app on the Effect client: those of 0.0.9 cannot read an agent or a session from the new server.
- Upgrade every app that calls `runWithLocalTools`. The one of 0.0.9 stops at an event type it does not know, and takes no option against it.
- In an app that changes a session's model with `POST /v1/sessions/{session_id}/runtime`, drop `harness` from that request: 0.0.9 requires it and this release refuses it.
- In an app that uses session tokens and names an `actor` anywhere, in a token's requests or when its server starts a turn, mint a new token for each person with that `actor`. 0.0.9 refuses the field when a token is minted. This release refuses an `actor` that the token was not minted for, and a token without one cannot answer an approval or a question in a turn started for a person.

After the deploy:

1. If you used `DEEPSEEK_API_KEY`, save that key as a provider credential in each workspace that runs DeepSeek models.
2. If `CHECKFU_API_DOMAIN` is set, read each OAuth client's `redirect_uri` and register it with the service if it changed.
3. Upgrade the runners on your own machines. Remove `--unrestricted-egress` from their start command.
4. Upgrade the other apps on the Promise client, and delete `allowUnknownEventTypes` from them.
5. Upgrade the apps on the Python client. It needs Python 3.12, and it now reads `CHECKFU_WORKSPACE`: unset that variable where the app is to stay in the default workspace.

Steps 4 and 5 come after the server because an upgraded client sends a request again when its answer is lost, and a server of 0.0.9 can start a second paid run for it.

Once sessions have run on this release, go forward: if something is wrong, move to a later release and not back to 0.0.9. A rollback keeps the stored data as this release left it. A session that ran a turn on this release runs no more turns on 0.0.9; it goes on once this release is back. A session on `workspace-default` or `workspace-fast` ends for good with its first message on 0.0.9, so give those agents and sessions a model of their own first. Other notes name smaller effects of a rollback on what they describe.

Config changes: none
